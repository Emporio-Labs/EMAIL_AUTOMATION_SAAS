-- T11: a scheduler dies after its send created some jobs, before marking progress.
-- The takeover must send only the recipients that have no job yet.
insert into public.campaigns (id, tenant_id, name) values ('00000000-0000-0000-0000-0000000000c3', '00000000-0000-0000-0000-0000000000b1', 'Crash');
insert into public.campaign_contacts (campaign_id, email, source_type, created_at)
select '00000000-0000-0000-0000-0000000000c3', 'crash' || g || '@test.local', 'manual', now() - make_interval(secs => 100 - g)
from generate_series(1, 5) g;

do $$
declare first_ids uuid[]; second_ids uuid[]; have_job uuid[]; to_send uuid[]; blocked boolean := false;
begin
  -- Scheduler 1 claims the chunk, creates jobs for 3 recipients, then dies (no markProcessed, no release).
  select array_agg(id) into first_ids from public.claim_campaign_contacts('00000000-0000-0000-0000-0000000000c3', 5, gen_random_uuid());
  insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
  select '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c3', cc.id, 'f@test.local', cc.email, 's', 'h1'
  from public.campaign_contacts cc where cc.id = any(first_ids[1:3]);

  -- Within 10 minutes nobody can take the chunk.
  assert (select count(*) from public.claim_campaign_contacts('00000000-0000-0000-0000-0000000000c3', 5, gen_random_uuid())) = 0, 'claim should still be held';

  -- After the claim expires, scheduler 2 takes the same 5 recipients...
  update public.campaign_contacts set claimed_at = now() - interval '11 minutes' where campaign_id = '00000000-0000-0000-0000-0000000000c3';
  select array_agg(id) into second_ids from public.claim_campaign_contacts('00000000-0000-0000-0000-0000000000c3', 5, gen_random_uuid());
  assert cardinality(second_ids) = 5, 'takeover should claim all 5';

  -- ...and the pre-check (the scheduler's contactIdsWithJobs query) finds the 3 already sent.
  select array_agg(campaign_contact_id) into have_job from public.email_jobs where campaign_contact_id = any(second_ids);
  select array_agg(x) into to_send from unnest(second_ids) x where not x = any(have_job);
  assert cardinality(have_job) = 3 and cardinality(to_send) = 2,
    format('expected 3 done / 2 to send, got %s / %s', cardinality(have_job), cardinality(to_send));

  -- Even if the pre-check were skipped, the unique key refuses re-creating the 3 jobs.
  begin
    insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
    select '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c3', cc.id, 'f@test.local', cc.email, 's', 'h1'
    from public.campaign_contacts cc where cc.id = any(second_ids);
  exception when unique_violation then blocked := true;
  end;
  assert blocked, 'resend of already-sent recipients was accepted';

  -- Normal path: send the 2; every recipient ends with exactly one job.
  insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
  select '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c3', cc.id, 'f@test.local', cc.email, 's', 'h1'
  from public.campaign_contacts cc where cc.id = any(to_send);
  assert (select count(*) from public.email_jobs where campaign_id = '00000000-0000-0000-0000-0000000000c3') = 5, 'expected exactly 5 jobs';
  assert (select count(distinct to_email) from public.email_jobs where campaign_id = '00000000-0000-0000-0000-0000000000c3') = 5, 'someone got two emails';
  raise notice 'PASS T11 crash mid-chunk: takeover sends only the missing 2; 5 recipients = 5 jobs, no duplicates';
end $$;
