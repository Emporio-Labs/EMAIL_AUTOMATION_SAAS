/**
 * campaign-scheduler.ts
 *
 * Background job: starts campaigns whose scheduled_at has passed and sends
 * running campaigns in chunks through the normal /v1/send pipeline, so
 * suppression, quota, tracking and unsubscribe rules all apply.
 *
 * Progress lives in campaign_contacts.processed_at, so a paused campaign
 * resumes where it stopped.
 *
 * Duplicate-send protection (flaw B1), see migration 0021:
 *   - only the instance holding the 'campaign-scheduler' lease runs a tick;
 *   - recipients are claimed atomically (claim_campaign_contacts), so two
 *     schedulers never get the same recipient;
 *   - every job stores its campaign_contact_id under a unique index, and a
 *     claimed recipient that already has a job (e.g. after a crash between
 *     sending and marking progress) is marked done instead of sent again.
 */

import type { Request } from 'express';
import { randomUUID } from 'crypto';
import { hostname } from 'os';
import { supabaseAdmin } from './lib/supabase';
import { PLAN_LIMITS, resolvePlanLimit, type PlanName } from './config/plans';
import { handleSend, type SendResponse } from './routes/send';
import { processTenantLimits } from './utils/tenant-limits';
import { contactIdByEmail, splitByExistingJobs, splitSendResult, type ClaimedContact } from './utils/campaign-chunk';

const TICK_INTERVAL_MS = 15 * 1000;
const MAX_CHUNK = 500;
// Per tick, per campaign; keeps one big campaign from starving the others.
const MAX_CHUNKS_PER_TICK = 10;

const LEASE_NAME = 'campaign-scheduler';
// Renewed before every chunk, so it only lapses if this instance stops working.
const LEASE_TTL_SECONDS = 60;
const INSTANCE_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

type CampaignRow = {
  id: string;
  tenant_id: string;
  subject: string | null;
  html: string | null;
  from_email: string | null;
};

type SendOutcome = { status: number; body: Record<string, any> };

function captureResponse(): { response: SendResponse; result: () => SendOutcome } {
  let status = 200;
  let body: Record<string, any> = {};
  const response: SendResponse = {
    status(code: number) {
      status = code;
      return {
        json(value: unknown) {
          body = (value ?? {}) as Record<string, any>;
          return value;
        },
      };
    },
    setHeader: () => undefined,
  };
  return { response, result: () => ({ status, body }) };
}

async function loadTenant(tenantId: string): Promise<Request['tenant'] | null> {
  const { data: tenant } = await supabaseAdmin
    .from('tenants')
    .select('id, name, slug, plan, rate_limit, monthly_email_limit, monthly_email_count, last_billing_reset, is_suspended, max_domains, max_sending_addresses, max_recipients_per_send, can_send_marketing, can_use_webhooks, can_track_opens, can_track_clicks, force_sandbox, trial_ends_at, internal_notes')
    .eq('id', tenantId)
    .maybeSingle();

  if (!tenant) return null;
  const limits = await processTenantLimits(tenant as any);

  return {
    id: tenant.id,
    name: tenant.name,
    slug: tenant.slug,
    role: 'scheduler',
    plan: limits.plan,
    rateLimit: limits.rateLimit,
    monthlyEmailLimit: limits.monthlyEmailLimit,
    monthlyEmailCount: limits.monthlyEmailCount,
    isSuspended: limits.isSuspended,
    max_domains: limits.max_domains,
    max_sending_addresses: limits.max_sending_addresses,
    max_recipients_per_send: limits.max_recipients_per_send,
    can_send_marketing: limits.can_send_marketing,
    can_use_webhooks: limits.can_use_webhooks,
    can_track_opens: limits.can_track_opens,
    can_track_clicks: limits.can_track_clicks,
    force_sandbox: limits.force_sandbox,
    trial_ends_at: limits.trial_ends_at,
    internal_notes: limits.internal_notes,
  };
}

async function setCampaign(id: string, fields: Record<string, unknown>): Promise<void> {
  await supabaseAdmin
    .from('campaigns')
    .update({ ...fields, updated_at: new Date().toISOString() })
    .eq('id', id);
}

/** Takes or renews the leader lease. False means another instance is the scheduler. */
async function holdLease(): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('acquire_scheduler_lease', {
    p_name: LEASE_NAME,
    p_holder: INSTANCE_ID,
    p_ttl_seconds: LEASE_TTL_SECONDS,
  });
  if (error) {
    // Fail closed: without the lease we cannot rule out a second sender.
    console.error('[campaign-scheduler] Could not acquire leader lease:', error.message);
    return false;
  }
  return data === true;
}

/** Ids among contactIds that already have an email job (the unique per-recipient key). */
async function contactIdsWithJobs(contactIds: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < contactIds.length; i += 150) {
    const { data, error } = await supabaseAdmin
      .from('email_jobs')
      .select('campaign_contact_id')
      .in('campaign_contact_id', contactIds.slice(i, i + 150));
    if (error) throw new Error(`Failed to check existing jobs: ${error.message}`);
    (data ?? []).forEach((row) => {
      if (row.campaign_contact_id) found.add(row.campaign_contact_id);
    });
  }
  return found;
}

async function markProcessed(contactIds: string[], skippedReason: string | null): Promise<void> {
  for (let i = 0; i < contactIds.length; i += 150) {
    await supabaseAdmin
      .from('campaign_contacts')
      .update({ processed_at: new Date().toISOString(), skipped_reason: skippedReason })
      .in('id', contactIds.slice(i, i + 150));
  }
}

/** Sends one chunk. Returns false when the campaign should stop for this tick. */
async function sendChunk(campaign: CampaignRow): Promise<boolean> {
  // Re-read status each chunk so Pause takes effect within one chunk.
  const { data: current } = await supabaseAdmin
    .from('campaigns')
    .select('status')
    .eq('id', campaign.id)
    .maybeSingle();
  if (current?.status !== 'running') return false;

  const tenant = await loadTenant(campaign.tenant_id);
  if (!tenant || tenant.isSuspended) {
    await setCampaign(campaign.id, { status: 'paused', last_error: 'Account suspended' });
    return false;
  }

  if (!campaign.subject || !campaign.html || !campaign.from_email) {
    await setCampaign(campaign.id, { status: 'paused', last_error: 'Campaign needs a subject, content and From address' });
    return false;
  }

  const planLimits = PLAN_LIMITS[(tenant.plan ?? 'free') as PlanName] ?? PLAN_LIMITS.free;
  // Use up the remaining monthly quota exactly, then pause on the next chunk.
  const quotaLeft = (tenant.monthlyEmailLimit ?? 0) - (tenant.monthlyEmailCount ?? 0);
  if (quotaLeft <= 0) {
    await setCampaign(campaign.id, { status: 'paused', last_error: 'Monthly email limit reached. Upgrade your plan or wait for next month, then resume.' });
    return false;
  }
  const chunkSize = Math.min(
    MAX_CHUNK,
    quotaLeft,
    resolvePlanLimit(tenant.max_recipients_per_send, planLimits.max_recipients_per_send) ?? MAX_CHUNK,
  );

  // Claim this chunk atomically: no other scheduler can get these recipients.
  const claimToken = randomUUID();
  const { data: claimedRows, error: claimError } = await supabaseAdmin.rpc('claim_campaign_contacts', {
    p_campaign_id: campaign.id,
    p_limit: chunkSize,
    p_claim_token: claimToken,
  });
  if (claimError) {
    console.error(`[campaign-scheduler] Failed to claim recipients for ${campaign.id}:`, claimError.message);
    return false;
  }
  const claimed = (claimedRows ?? []) as ClaimedContact[];

  if (claimed.length === 0) {
    // Nothing claimable. Complete only when no recipient is left at all; otherwise
    // the rest are held by a claim in progress (or an abandoned one that will expire).
    const { count, error: countError } = await supabaseAdmin
      .from('campaign_contacts')
      .select('id', { count: 'exact', head: true })
      .eq('campaign_id', campaign.id)
      .is('processed_at', null);
    if (!countError && count === 0) {
      await setCampaign(campaign.id, { status: 'completed', completed_at: new Date().toISOString(), last_error: null });
      console.log(`[campaign-scheduler] Campaign ${campaign.id} completed`);
    }
    return false;
  }

  try {
    return await sendClaimed(campaign, tenant, claimed);
  } finally {
    // Hand back recipients not marked processed (temporary errors) so the next tick
    // retries them. Safe: the unique per-recipient key blocks a second job.
    const { error: releaseError } = await supabaseAdmin.rpc('release_campaign_contacts', { p_claim_token: claimToken });
    if (releaseError) {
      console.error(`[campaign-scheduler] Failed to release claim for ${campaign.id} (it expires on its own):`, releaseError.message);
    }
  }
}

/** Sends one claimed chunk. Returns false when the campaign should stop for this tick. */
async function sendClaimed(
  campaign: CampaignRow,
  tenant: NonNullable<Request['tenant']>,
  claimed: ClaimedContact[],
): Promise<boolean> {
  // A recipient that already has a job was sent before (e.g. the process died
  // after sending, before marking progress): mark it done, never send again.
  const { alreadySent, toSend } = splitByExistingJobs(claimed, await contactIdsWithJobs(claimed.map((row) => row.id)));
  if (alreadySent.length > 0) {
    await markProcessed(alreadySent.map((row) => row.id), null);
  }
  if (toSend.length === 0) return true;

  const { response, result } = captureResponse();
  await handleSend(
    {
      tenant,
      body: {
        subject: campaign.subject,
        html: campaign.html,
        from: campaign.from_email,
        toEmails: toSend.map((row) => row.email),
        campaignId: campaign.id,
        emailType: 'marketing',
      },
    },
    response,
    { campaignContactIdByEmail: contactIdByEmail(toSend) },
  );
  const { status, body } = result();
  const ids = toSend.map((row) => row.id);

  if (status === 202 || status === 207 || status === 502) {
    // Jobs exist (queued, or recorded as failed): never resend these recipients.
    const { sent, skipped } = splitSendResult(toSend, await contactIdsWithJobs(ids));
    await markProcessed(sent, null);
    await markProcessed(skipped, 'suppressed_or_unsubscribed');
    if (status === 502) {
      await setCampaign(campaign.id, { last_error: 'Some emails could not be queued; see mail history' });
    }
    return true;
  }

  if (status === 422 || (status === 400 && body.error === 'No recipients resolved')) {
    await markProcessed(ids, 'suppressed_or_unsubscribed');
    return true;
  }

  if (status === 402) {
    await setCampaign(campaign.id, { status: 'paused', last_error: 'Monthly email limit reached. Upgrade your plan or wait for next month, then resume.' });
    return false;
  }

  if (status === 403 || status === 404 || status === 400) {
    await setCampaign(campaign.id, { status: 'failed', last_error: body.error ?? `Send refused (${status})` });
    return false;
  }

  // 5xx before jobs were created (or a unique-key clash with a parallel send): the
  // claim is released and the next tick retries; anyone who got a job is skipped then.
  await setCampaign(campaign.id, { last_error: body.error ?? `Temporary error (${status}); retrying` });
  return false;
}

let ticking = false;

export async function runSchedulerTick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    // Only one instance schedules at a time (several API instances may run).
    if (!(await holdLease())) return;

    const now = new Date().toISOString();

    // Claim due campaigns. The status filter makes this safe if two ticks race.
    const { data: started } = await supabaseAdmin
      .from('campaigns')
      .update({ status: 'running', started_at: now, updated_at: now, last_error: null })
      .eq('status', 'scheduled')
      .lte('scheduled_at', now)
      .select('id');
    for (const row of started ?? []) {
      console.log(`[campaign-scheduler] Started scheduled campaign ${row.id}`);
    }

    const { data: running, error } = await supabaseAdmin
      .from('campaigns')
      .select('id, tenant_id, subject, html, from_email')
      .eq('status', 'running');

    if (error) {
      console.error('[campaign-scheduler] Failed to load running campaigns:', error.message);
      return;
    }

    for (const campaign of (running ?? []) as CampaignRow[]) {
      for (let i = 0; i < MAX_CHUNKS_PER_TICK; i++) {
        // Renew the lease before each chunk; stop if another instance took over.
        if (!(await holdLease())) return;
        try {
          if (!(await sendChunk(campaign))) break;
        } catch (err) {
          console.error(`[campaign-scheduler] Chunk failed for ${campaign.id}:`, err);
          break;
        }
      }
    }
  } finally {
    ticking = false;
  }
}

export function startCampaignScheduler(): void {
  void runSchedulerTick();
  setInterval(() => void runSchedulerTick(), TICK_INTERVAL_MS);
  console.log('[campaign-scheduler] Started — checking every 15 seconds.');
}
