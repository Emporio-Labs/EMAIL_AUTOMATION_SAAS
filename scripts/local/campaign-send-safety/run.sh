#!/usr/bin/env bash
# Database tests for the campaign duplicate-send protection (flaw B1, migration 0021).
# Applies every migration to a throwaway postgres:15 container (with stand-ins for
# the few Supabase objects they use), then checks atomic claims, release, the
# unique per-recipient key, the leader lease, grants, a two-scheduler race and a
# crash mid-chunk. Needs Docker only; never touches a real database.
#
# Usage: bash scripts/local/campaign-send-safety/run.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
NAME="swm-send-safety-$$"
C=00000000-0000-0000-0000-0000000000

psql_in() { docker exec -i "$NAME" psql -q -U postgres -v ON_ERROR_STOP=1 "$@"; }
# Migrations: hide "already exists, skipping" notices; errors still print.
psql_migrate() { docker exec -i -e PGOPTIONS='-c client_min_messages=warning' "$NAME" psql -q -U postgres -v ON_ERROR_STOP=1 "$@"; }
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=test postgres:15 >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME" pg_isready -U postgres -q && break; sleep 1; done

psql_in < "$HERE/00_supabase_stub.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do
  psql_migrate < "$f" >/dev/null || { echo "FAIL applying $(basename "$f")"; exit 1; }
done
# 0020 and 0021 must be safe to run twice (e.g. if 0017 was applied from the branch before).
psql_migrate < "$ROOT/supabase/migrations/0020_campaign_scheduling.sql" >/dev/null
psql_migrate < "$ROOT/supabase/migrations/0021_campaign_send_safety.sql" >/dev/null
echo "PASS all migrations apply, and 0020/0021 re-run cleanly"

psql_in < "$HERE/10_tests.sql" 2>&1 | sed 's/^psql:<stdin>:[0-9]*: //'

# Race: scheduler A holds its claim's row locks for 3 s while B claims.
psql_in -c "
insert into public.campaigns (id, tenant_id, name) values ('${C}c2', '${C}b1', 'Race');
insert into public.campaign_contacts (campaign_id, email, source_type, created_at)
select '${C}c2', 'race' || g || '@test.local', 'manual', now() - make_interval(secs => 100 - g) from generate_series(1, 20) g;
create table public.t_race (who text, id uuid);"
psql_in -c "begin; insert into public.t_race select 'A', id from public.claim_campaign_contacts('${C}c2', 10, gen_random_uuid()); select pg_sleep(3); commit;" >/dev/null &
sleep 1
psql_in -c "insert into public.t_race select 'B', id from public.claim_campaign_contacts('${C}c2', 10, gen_random_uuid());" >/dev/null
wait
psql_in -c "do \$\$ begin
  assert (select count(*) from public.t_race a join public.t_race b on a.id = b.id and a.who = 'A' and b.who = 'B') = 0, 'race: A and B share recipients';
  assert (select count(distinct id) from public.t_race) = 20, 'race: expected 20 distinct claims';
  raise notice 'PASS T10 two schedulers racing get disjoint recipients without waiting';
end \$\$;" 2>&1 | sed 's/^psql:<stdin>:[0-9]*: //'

psql_in < "$HERE/20_crash_mid_chunk.sql" 2>&1 | sed 's/^psql:<stdin>:[0-9]*: //'
echo "All campaign send-safety database tests passed."
