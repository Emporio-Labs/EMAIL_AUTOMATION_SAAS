-- Stop duplicate campaign emails (flaw B1). Before this, two API instances, or
-- one instance restarting mid-chunk, could pick the same pending recipients and
-- send them the campaign twice. Three layers, each enough on its own for its case:
--   1. A unique per-recipient key: at most one email job per campaign recipient.
--   2. Atomic chunk claims: a recipient is handed to one scheduler at a time.
--   3. A leader lease: one scheduler instance runs at a time.

-- 1. Unique per-recipient key. New column, so existing rows (all null) cannot clash.
alter table public.email_jobs
  add column if not exists campaign_contact_id uuid null
    references public.campaign_contacts(id) on delete set null;

create unique index if not exists uq_email_jobs_campaign_contact
  on public.email_jobs(campaign_contact_id)
  where campaign_contact_id is not null;

-- 2. Atomic chunk claims. A claim older than p_stale_after_seconds is treated as
--    abandoned (its scheduler died) and can be claimed again; layer 1 still stops
--    a resend for anyone whose job was already created.
alter table public.campaign_contacts
  add column if not exists claimed_at  timestamptz null,
  add column if not exists claim_token uuid null;

create or replace function public.claim_campaign_contacts(
  p_campaign_id uuid,
  p_limit integer,
  p_claim_token uuid,
  p_stale_after_seconds integer default 600
)
returns table (id uuid, email text) as $$
begin
  return query
  update public.campaign_contacts cc
     set claimed_at = now(), claim_token = p_claim_token
   where cc.id in (
     select c.id
       from public.campaign_contacts c
      where c.campaign_id = p_campaign_id
        and c.processed_at is null
        and (c.claimed_at is null
             or c.claimed_at < now() - make_interval(secs => p_stale_after_seconds))
      order by c.created_at
      limit p_limit
      for update skip locked
   )
  returning cc.id, cc.email;
end;
$$ language plpgsql security definer set search_path = public;

-- Hands unprocessed recipients of a claim back (after a temporary send error).
create or replace function public.release_campaign_contacts(p_claim_token uuid)
returns void as $$
begin
  update public.campaign_contacts
     set claimed_at = null, claim_token = null
   where claim_token = p_claim_token
     and processed_at is null;
end;
$$ language plpgsql security definer set search_path = public;

-- 3. Leader lease. The holder renews it while it works; another instance can take
--    over only after it expires.
create table if not exists public.scheduler_leases (
  name       text primary key,
  holder     text not null,
  expires_at timestamptz not null
);

alter table public.scheduler_leases enable row level security;

create or replace function public.acquire_scheduler_lease(
  p_name text,
  p_holder text,
  p_ttl_seconds integer
)
returns boolean as $$
declare
  v_holder text;
begin
  insert into public.scheduler_leases as l (name, holder, expires_at)
  values (p_name, p_holder, now() + make_interval(secs => p_ttl_seconds))
  on conflict (name) do update
     set holder = excluded.holder, expires_at = excluded.expires_at
   where l.expires_at < now() or l.holder = excluded.holder
  returning l.holder into v_holder;

  return v_holder is not null;
end;
$$ language plpgsql security definer set search_path = public;

-- Only the API (service role) may call these.
revoke all on function public.claim_campaign_contacts(uuid, integer, uuid, integer) from public, anon, authenticated;
revoke all on function public.release_campaign_contacts(uuid) from public, anon, authenticated;
revoke all on function public.acquire_scheduler_lease(text, text, integer) from public, anon, authenticated;
