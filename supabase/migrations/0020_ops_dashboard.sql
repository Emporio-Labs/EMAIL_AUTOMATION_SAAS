-- Operations dashboard for YUGAAS: the client systems we run, their health
-- checks, and an issues list. Only the API reads these, with the service role,
-- so row level security is on with no policies (same as 0019).

-- ── Clients ──────────────────────────────────────────────────────────────────
-- One row per client system (Chapter 5 café, FitFlix, ...). Report emails are
-- matched to a client by tags.client = slug, or, for senders that don't tag
-- yet, by from_email = report_from_email.
create table if not exists public.ops_clients (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null,
  slug               text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{0,49}$'),
  active             boolean not null default true,
  sort_order         integer not null default 0,
  -- Scheduled report. reports_enabled = false means "not set up yet": no
  -- missed-report alerts.
  reports_enabled    boolean not null default false,
  report_from_email  text null,
  report_weekday     smallint not null default 1 check (report_weekday between 0 and 6), -- 0 = Sunday
  report_time        text not null default '09:00' check (report_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'), -- IST
  report_recipient   text null,
  -- Health check: GET this URL every few minutes; 2xx/3xx = up.
  health_url         text null,
  -- "Send now": POST this URL with Authorization: Bearer <trigger_secret>.
  trigger_url        text null,
  trigger_secret     text null,
  notes              text null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ── Health checks ────────────────────────────────────────────────────────────
create table if not exists public.ops_health_checks (
  id           bigserial primary key,
  client_id    uuid not null references public.ops_clients(id) on delete cascade,
  checked_at   timestamptz not null default now(),
  ok           boolean not null,
  status_code  integer null,
  response_ms  integer null,
  error        text null
);
create index if not exists idx_ops_health_checks_client_time
  on public.ops_health_checks(client_id, checked_at desc);

-- ── Issues (to-do list) ──────────────────────────────────────────────────────
create table if not exists public.ops_issues (
  id          uuid primary key default gen_random_uuid(),
  client_id   uuid null references public.ops_clients(id) on delete set null,
  title       text not null check (char_length(title) between 1 and 200),
  details     text null,
  status      text not null default 'open' check (status in ('open', 'in_progress', 'done')),
  priority    text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  due_date    date null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  done_at     timestamptz null
);
create index if not exists idx_ops_issues_status on public.ops_issues(status);

-- Report emails are looked up by client tag.
create index if not exists idx_email_jobs_tag_client
  on public.email_jobs ((tags ->> 'client'))
  where tags ? 'client';

alter table public.ops_clients enable row level security;
alter table public.ops_health_checks enable row level security;
alter table public.ops_issues enable row level security;

grant all on public.ops_clients, public.ops_health_checks, public.ops_issues to service_role;
grant usage, select on sequence public.ops_health_checks_id_seq to service_role;

-- ── Starting clients ─────────────────────────────────────────────────────────
-- Chapter 5 sends its weekly report from reports@yugaas.in every Monday 09:00
-- IST. The others are placeholders until their automation is built.
insert into public.ops_clients (name, slug, sort_order, reports_enabled, report_from_email, health_url, notes)
values
  ('Chapter 5 Café', 'chapter5', 1, true, 'reports@yugaas.in',
   'https://pos.chapter5.in/api/trpc/system.health?input=%7B%22json%22%3A%7B%22timestamp%22%3A0%7D%7D',
   'Café POS. Weekly sale report + backup link, Monday 09:00 IST.'),
  ('FitFlix', 'fitflix', 2, false, null, null, 'Weekly report not set up yet.'),
  ('WrenchCloud', 'wrenchcloud', 3, false, null, null, 'Weekly report not set up yet.'),
  ('AAAyan Immunotech', 'aaayan', 4, false, null, null, 'Weekly report not set up yet.')
on conflict (slug) do nothing;
