/**
 * ops-health-checker.ts
 *
 * Background job: every 5 minutes, GET each active ops client's health URL and
 * record the result for the operations dashboard. Checks older than 30 days
 * are deleted once an hour.
 *
 * Called once from index.ts on startup.
 */

import { supabaseAdmin } from './lib/supabase';
import { probeUrl } from './lib/ops';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;
const PURGE_INTERVAL_MS = 60 * 60 * 1000;
const KEEP_DAYS = 30;

export async function checkClientHealth(client: { id: string; health_url: string }): Promise<void> {
  const result = await probeUrl(client.health_url);
  const { error } = await supabaseAdmin.from('ops_health_checks').insert({ client_id: client.id, ...result });
  if (error) console.error(`[ops-health] Failed to record check for ${client.id}:`, error.message);
}

export async function checkAllClients(): Promise<void> {
  const { data: clients, error } = await supabaseAdmin
    .from('ops_clients')
    .select('id, health_url')
    .eq('active', true)
    .not('health_url', 'is', null);

  if (error) {
    console.error('[ops-health] Failed to load clients:', error.message);
    return;
  }

  await Promise.all((clients ?? []).map((c) => checkClientHealth(c as { id: string; health_url: string })));
}

async function purgeOldChecks(): Promise<void> {
  const cutoff = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { error } = await supabaseAdmin.from('ops_health_checks').delete().lt('checked_at', cutoff);
  if (error) console.error('[ops-health] Purge failed:', error.message);
}

export function startOpsHealthChecker(): void {
  const run = () => checkAllClients().catch((err) => console.error('[ops-health] Run failed:', (err as Error).message));
  run();
  setInterval(run, CHECK_INTERVAL_MS);
  setInterval(() => void purgeOldChecks(), PURGE_INTERVAL_MS);
  console.log('[ops-health] Started — checking client systems every 5 minutes.');
}
