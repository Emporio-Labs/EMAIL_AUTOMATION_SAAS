\set ON_ERROR_STOP 1
-- Seed: one tenant, one campaign, 10 recipients in a fixed order.
insert into auth.users (id, email) values ('00000000-0000-0000-0000-0000000000a1', 'owner@test.local');
insert into public.tenants (id, name, owner_user_id) values ('00000000-0000-0000-0000-0000000000b1', 'B1 Test', '00000000-0000-0000-0000-0000000000a1');
insert into public.campaigns (id, tenant_id, name) values ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000b1', 'Diwali');
insert into public.campaign_contacts (campaign_id, email, source_type, created_at)
select '00000000-0000-0000-0000-0000000000c1', 'r' || g || '@test.local', 'manual', now() - make_interval(secs => 100 - g)
from generate_series(1, 10) g;
insert into public.email_html_contents (hash, html) values ('h1', '<p>x</p>') on conflict do nothing;

create temp table t_claims (token text, id uuid);
create or replace function pg_temp.claim(tok text, n int) returns int language plpgsql as $$
declare c int;
begin
  insert into t_claims select tok, x.id from public.claim_campaign_contacts('00000000-0000-0000-0000-0000000000c1', n, md5(tok)::uuid) x;
  select count(*) into c from t_claims where token = tok; return c;
end $$;

do $$ begin
  -- T1: two claims in a row never share a recipient
  assert pg_temp.claim('t1', 4) = 4, 'T1 first claim should get 4';
  assert pg_temp.claim('t2', 4) = 4, 'T1 second claim should get 4';
  assert (select count(distinct id) from t_claims) = 8, 'T1 claims overlap';
  -- T2/T3: only the 2 unclaimed remain; then nothing
  assert pg_temp.claim('t3', 4) = 2, 'T2 should get the last 2';
  assert pg_temp.claim('t3b', 4) = 0, 'T3 everything is claimed, expected 0';
  raise notice 'PASS T1-T3 sequential claims are disjoint and exhaust the campaign';

  -- T4: release hands unprocessed rows back
  perform public.release_campaign_contacts(md5('t3')::uuid);
  assert pg_temp.claim('t4', 4) = 2, 'T4 released rows should be claimable again';
  assert (select count(*) from t_claims a join t_claims b on a.id = b.id where a.token = 't3' and b.token = 't4') = 2, 'T4 should re-claim the same 2';
  raise notice 'PASS T4 release returns unprocessed recipients';

  -- T5: processed rows are never released or re-claimed
  update public.campaign_contacts set processed_at = now() where id in (select id from t_claims where token = 't1');
  perform public.release_campaign_contacts(md5('t1')::uuid);
  assert pg_temp.claim('t5', 10) = 0, 'T5 processed rows must not be claimable';
  raise notice 'PASS T5 processed recipients stay done';

  -- T6: a claim abandoned for over 10 minutes (crashed scheduler) can be taken over
  update public.campaign_contacts set claimed_at = now() - interval '11 minutes' where claim_token = md5('t2')::uuid;
  assert pg_temp.claim('t6', 10) = 4, 'T6 stale claim should be reclaimable';
  raise notice 'PASS T6 abandoned claims expire and are reclaimed';
end $$;

-- T7: unique per-recipient key — a second job for the same campaign recipient is refused
do $$
declare cid uuid; dup_blocked boolean := false; batch_blocked boolean := false;
begin
  select id into cid from public.campaign_contacts order by created_at limit 1;
  insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
  values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c1', cid, 'f@test.local', 'r1@test.local', 's', 'h1');
  begin
    insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
    values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c1', cid, 'f@test.local', 'r1@test.local', 's', 'h1');
  exception when unique_violation then dup_blocked := true;
  end;
  assert dup_blocked, 'T7 duplicate job was accepted';
  -- A batch that contains one duplicate inserts nothing (the scheduler then retries without it)
  begin
    insert into public.email_jobs (tenant_id, campaign_id, campaign_contact_id, from_email, to_email, subject, html_hash)
    select '00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000c1', id, 'f@test.local', email, 's', 'h1'
    from public.campaign_contacts order by created_at limit 3;
  exception when unique_violation then batch_blocked := true;
  end;
  assert batch_blocked, 'T7 batch with a duplicate was accepted';
  assert (select count(*) from public.email_jobs where campaign_contact_id is not null) = 1, 'T7 partial batch was written';
  -- Jobs without a campaign recipient (normal /v1/send) are unaffected
  insert into public.email_jobs (tenant_id, from_email, to_email, subject, html_hash)
  values ('00000000-0000-0000-0000-0000000000b1', 'f@test.local', 'x@test.local', 's', 'h1'),
         ('00000000-0000-0000-0000-0000000000b1', 'f@test.local', 'x@test.local', 's', 'h1');
  raise notice 'PASS T7 one job per campaign recipient; batches with a duplicate write nothing; normal sends unaffected';
end $$;

-- T8: leader lease
do $$ begin
  assert public.acquire_scheduler_lease('campaign-scheduler', 'A', 60), 'T8 A should get the lease';
  assert not public.acquire_scheduler_lease('campaign-scheduler', 'B', 60), 'T8 B must not get a held lease';
  assert public.acquire_scheduler_lease('campaign-scheduler', 'A', 60), 'T8 A should renew';
  update public.scheduler_leases set expires_at = now() - interval '1 second' where name = 'campaign-scheduler';
  assert public.acquire_scheduler_lease('campaign-scheduler', 'B', 60), 'T8 B should take over after expiry';
  assert not public.acquire_scheduler_lease('campaign-scheduler', 'A', 60), 'T8 A must not steal it back';
  raise notice 'PASS T8 one lease holder at a time; takeover only after expiry';
end $$;

-- T9: callers other than the service role cannot run the functions
do $$
declare blocked int := 0;
begin
  set local role authenticated;
  begin perform public.acquire_scheduler_lease('x', 'y', 1); exception when insufficient_privilege then blocked := blocked + 1; end;
  begin perform public.claim_campaign_contacts(gen_random_uuid(), 1, gen_random_uuid()); exception when insufficient_privilege then blocked := blocked + 1; end;
  begin perform public.release_campaign_contacts(gen_random_uuid()); exception when insufficient_privilege then blocked := blocked + 1; end;
  reset role;
  assert blocked = 3, format('T9 only %s of 3 functions blocked for authenticated', blocked);
  raise notice 'PASS T9 anon/authenticated cannot call the functions';
end $$;
