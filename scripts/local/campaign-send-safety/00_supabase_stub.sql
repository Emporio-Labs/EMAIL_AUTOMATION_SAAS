-- Stand-ins for the few Supabase objects the migrations use (test only; Supabase provides the real ones).
-- Minimal stand-ins for objects Supabase provides, so the real migrations apply on plain Postgres.
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text);
create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
create function auth.role() returns text language sql stable as $$ select 'service_role'::text $$;
