-- Phase 2 Step 3: Scoped API keys, channel-to-email verification, active offer
-- campaigns, and idempotent on-request sends.

-- 1. Scoped API keys (null = legacy full-access key).
alter table public.api_keys
  add column if not exists scopes text[] null;

-- 2. Verified channel-to-email links per tenant (e.g. whatsapp number -> email).
create table if not exists public.contact_channels (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references public.tenants(id) on delete cascade,
  contact_id  uuid null references public.contacts(id) on delete set null,
  channel     text not null check (channel in ('whatsapp', 'website')),
  address     text not null,
  email       text not null,
  verified    boolean not null default false,
  verified_at timestamptz null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, channel, address)
);

alter table public.contact_channels enable row level security;

create index if not exists idx_contact_channels_lookup
  on public.contact_channels(tenant_id, channel, address);

-- 3. Active offer campaigns that the chatbot can send on customer request.
alter table public.campaigns
  add column if not exists is_active_offer boolean not null default false;

create index if not exists idx_campaigns_active_offer
  on public.campaigns(tenant_id)
  where is_active_offer = true;

-- 4. Track on-request sends and prevent duplicate delivery on retries.
alter table public.email_jobs
  add column if not exists send_reason text null,
  add column if not exists request_ref text null;

create unique index if not exists idx_email_jobs_on_request_unique
  on public.email_jobs(tenant_id, request_ref)
  where request_ref is not null;
