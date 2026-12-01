import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/require-auth';
import { requireTenant } from '../middleware/require-tenant';
import { requireAdmin } from '../middleware/require-admin';
import { supabaseAdmin } from '../lib/supabase';
import { checkClientHealth } from '../ops-health-checker';
import {
  clientAlerts,
  matchEmailToClient,
  probeUrl,
  summariseHealth,
  summariseReports,
  triggerReport,
  type HealthCheck,
  type ReportEmail,
} from '../lib/ops';

// YUGAAS operations dashboard: client systems, their report emails and health,
// and an issues list. System admins only.
export const opsRouter = Router();
opsRouter.use(requireAuth);
opsRouter.use(requireTenant);
opsRouter.use(requireAdmin);

const HISTORY_WEEKS = 8;
const CLIENT_COLUMNS =
  'id, name, slug, active, sort_order, reports_enabled, report_from_email, report_weekday, report_time, report_recipient, health_url, trigger_url, trigger_secret, notes, created_at, updated_at';
const EMAIL_COLUMNS =
  'job_id, status, from_email, to_email, subject, tags, created_at, delivered_at, opened_at, open_count, failed_at, bounced_at, failure_reason';
const ISSUE_COLUMNS = 'id, client_id, title, details, status, priority, due_date, created_at, updated_at, done_at';

type ClientRow = {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  sort_order: number;
  reports_enabled: boolean;
  report_from_email: string | null;
  report_weekday: number;
  report_time: string;
  report_recipient: string | null;
  health_url: string | null;
  trigger_url: string | null;
  trigger_secret: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
};

/** Never send the trigger secret to the browser. */
export function publicClient(row: ClientRow) {
  const { trigger_secret, ...rest } = row;
  return { ...rest, has_trigger_secret: Boolean(trigger_secret) };
}

const httpUrl = z
  .string()
  .trim()
  .url()
  .max(1000)
  .refine((v) => /^https?:\/\//i.test(v), { message: 'Must be an http(s) URL' });

const nullable = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), schema.nullable());

export const clientSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{0,49}$/, 'Lowercase letters, numbers and dashes'),
  active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(1000).optional(),
  reports_enabled: z.boolean().optional(),
  report_from_email: nullable(z.string().trim().toLowerCase().email()).optional(),
  report_weekday: z.number().int().min(0).max(6).optional(),
  report_time: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/, 'HH:MM, 24-hour').optional(),
  report_recipient: nullable(z.string().trim().max(300)).optional(),
  health_url: nullable(httpUrl).optional(),
  trigger_url: nullable(httpUrl).optional(),
  // Omit to keep the stored secret; null or "" clears it.
  trigger_secret: nullable(z.string().min(8).max(500)).optional(),
  notes: nullable(z.string().max(2000)).optional(),
});

const ISSUE_STATUSES = ['open', 'in_progress', 'done'] as const;
const ISSUE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

export const issueSchema = z.object({
  client_id: nullable(z.string().uuid()).optional(),
  title: z.string().trim().min(1).max(200),
  details: nullable(z.string().max(5000)).optional(),
  status: z.enum(ISSUE_STATUSES).optional(),
  priority: z.enum(ISSUE_PRIORITIES).optional(),
  due_date: nullable(z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')).optional(),
});

type IssueRow = {
  id: string;
  status: (typeof ISSUE_STATUSES)[number];
  priority: (typeof ISSUE_PRIORITIES)[number];
  due_date: string | null;
  created_at: string;
};

const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 } as const;
const STATUS_RANK = { in_progress: 0, open: 1, done: 2 } as const;

/** Unfinished first, then most urgent, then soonest due, then newest. */
export function sortIssues<T extends IssueRow>(issues: T[]): T[] {
  return [...issues].sort((a, b) => {
    if (STATUS_RANK[a.status] !== STATUS_RANK[b.status]) return STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (PRIORITY_RANK[a.priority] !== PRIORITY_RANK[b.priority]) return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
    if (a.due_date !== b.due_date) {
      if (!a.due_date) return 1;
      if (!b.due_date) return -1;
      return a.due_date < b.due_date ? -1 : 1;
    }
    return a.created_at < b.created_at ? 1 : -1;
  });
}

/** PostgREST `or` filter for report emails of these clients. */
export function reportEmailFilter(clients: Pick<ClientRow, 'slug' | 'report_from_email'>[]): string | null {
  const slugs = clients.map((c) => c.slug).filter((s) => /^[a-z0-9-]+$/.test(s));
  const senders = [...new Set(clients.map((c) => c.report_from_email?.toLowerCase()).filter((e): e is string => !!e))]
    .filter((e) => !/["\\]/.test(e));
  const parts: string[] = [];
  if (slugs.length) parts.push(`tags->>client.in.(${slugs.join(',')})`);
  if (senders.length) parts.push(`from_email.in.(${senders.map((e) => `"${e}"`).join(',')})`);
  return parts.length ? parts.join(',') : null;
}

// GET /v1/admin/ops/overview — every client with report status, health and alerts.
opsRouter.get('/overview', async (_request, response) => {
  try {
    const now = new Date();
    const { data: clientRows, error: clientsError } = await supabaseAdmin
      .from('ops_clients')
      .select(CLIENT_COLUMNS)
      .order('sort_order', { ascending: true })
      .order('name', { ascending: true });
    if (clientsError) throw clientsError;
    const clients = (clientRows ?? []) as ClientRow[];

    const since = new Date(now.getTime() - (HISTORY_WEEKS + 1) * 7 * 24 * 60 * 60 * 1000).toISOString();
    const filter = reportEmailFilter(clients);
    const healthSince = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();

    const [emailsResult, checksResult, issuesResult] = await Promise.all([
      filter
        ? supabaseAdmin
            .from('email_jobs')
            .select(EMAIL_COLUMNS)
            .or(filter)
            .gte('created_at', since)
            .order('created_at', { ascending: false })
            .limit(1000)
        : Promise.resolve({ data: [], error: null }),
      supabaseAdmin
        .from('ops_health_checks')
        .select('client_id, checked_at, ok, status_code, response_ms, error')
        .gte('checked_at', healthSince)
        .order('checked_at', { ascending: false })
        .limit(5000),
      supabaseAdmin.from('ops_issues').select('client_id, status, priority').neq('status', 'done'),
    ]);
    if (emailsResult.error) throw emailsResult.error;
    if (checksResult.error) throw checksResult.error;
    if (issuesResult.error) throw issuesResult.error;

    const emailsByClient = new Map<string, ReportEmail[]>();
    for (const email of (emailsResult.data ?? []) as ReportEmail[]) {
      const client = matchEmailToClient(email, clients);
      if (!client) continue;
      const list = emailsByClient.get(client.id) ?? [];
      list.push(email);
      emailsByClient.set(client.id, list);
    }

    const checksByClient = new Map<string, HealthCheck[]>();
    for (const row of (checksResult.data ?? []) as (HealthCheck & { client_id: string })[]) {
      const { client_id, ...check } = row;
      const list = checksByClient.get(client_id) ?? [];
      list.push(check);
      checksByClient.set(client_id, list);
    }

    const openIssues = (issuesResult.data ?? []) as { client_id: string | null; priority: string }[];

    const result = clients.map((client) => {
      const report = summariseReports(client, emailsByClient.get(client.id) ?? [], now, HISTORY_WEEKS);
      const checks = checksByClient.get(client.id) ?? [];
      const health = summariseHealth(checks, now, Boolean(client.health_url));
      return {
        ...publicClient(client),
        report,
        health,
        recent_checks: checks.slice(0, 48).map((c) => ({ checked_at: c.checked_at, ok: c.ok, response_ms: c.response_ms })),
        alerts: client.active ? clientAlerts(report, health) : [],
        open_issues: openIssues.filter((i) => i.client_id === client.id).length,
      };
    });

    response.json({
      now: now.toISOString(),
      clients: result,
      open_issues: openIssues.length,
      urgent_issues: openIssues.filter((i) => i.priority === 'urgent' || i.priority === 'high').length,
    });
  } catch (error: any) {
    console.error('[ops overview] Error:', error);
    response.status(500).json({ error: 'Failed to load operations overview', detail: error.message });
  }
});

// POST /v1/admin/ops/clients
opsRouter.post('/clients', async (request, response) => {
  const parsed = clientSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }
  const { data, error } = await supabaseAdmin.from('ops_clients').insert(parsed.data).select(CLIENT_COLUMNS).single();
  if (error) {
    const status = error.code === '23505' ? 409 : 500;
    response.status(status).json({ error: status === 409 ? 'A client with that slug already exists' : 'Failed to create client', detail: error.message });
    return;
  }
  const created = data as ClientRow;
  if (created.health_url) await checkClientHealth({ id: created.id, health_url: created.health_url });
  response.status(201).json({ client: publicClient(created) });
});

// PATCH /v1/admin/ops/clients/:id
opsRouter.patch('/clients/:id', async (request, response) => {
  const parsed = clientSchema.partial().safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }
  const before = parsed.data.health_url ? await loadClient(request.params.id).catch(() => null) : null;
  const { data, error } = await supabaseAdmin
    .from('ops_clients')
    .update({ ...parsed.data, updated_at: new Date().toISOString() })
    .eq('id', request.params.id)
    .select(CLIENT_COLUMNS)
    .maybeSingle();
  if (error) {
    const status = error.code === '23505' ? 409 : 500;
    response.status(status).json({ error: status === 409 ? 'A client with that slug already exists' : 'Failed to update client', detail: error.message });
    return;
  }
  if (!data) {
    response.status(404).json({ error: 'Client not found' });
    return;
  }
  const updated = data as ClientRow;
  if (updated.health_url && before?.health_url !== updated.health_url) {
    await checkClientHealth({ id: updated.id, health_url: updated.health_url });
  }
  response.json({ client: publicClient(updated) });
});

// DELETE /v1/admin/ops/clients/:id — removes the client and its health checks;
// its issues stay, unassigned.
opsRouter.delete('/clients/:id', async (request, response) => {
  const { data, error } = await supabaseAdmin.from('ops_clients').delete().eq('id', request.params.id).select('id').maybeSingle();
  if (error) {
    response.status(500).json({ error: 'Failed to delete client', detail: error.message });
    return;
  }
  if (!data) {
    response.status(404).json({ error: 'Client not found' });
    return;
  }
  response.json({ ok: true });
});

async function loadClient(id: string): Promise<ClientRow | null> {
  const { data, error } = await supabaseAdmin.from('ops_clients').select(CLIENT_COLUMNS).eq('id', id).maybeSingle();
  if (error) throw error;
  return (data as ClientRow) ?? null;
}

// POST /v1/admin/ops/clients/:id/check-health — run a health check now.
opsRouter.post('/clients/:id/check-health', async (request, response) => {
  try {
    const client = await loadClient(request.params.id);
    if (!client) {
      response.status(404).json({ error: 'Client not found' });
      return;
    }
    if (!client.health_url) {
      response.status(400).json({ error: 'This client has no health URL' });
      return;
    }
    const result = await probeUrl(client.health_url);
    const { error } = await supabaseAdmin.from('ops_health_checks').insert({ client_id: client.id, ...result });
    if (error) throw error;
    response.json({ check: result });
  } catch (error: any) {
    response.status(500).json({ error: 'Health check failed', detail: error.message });
  }
});

// POST /v1/admin/ops/clients/:id/send-report — ask the client system to send its report now.
opsRouter.post('/clients/:id/send-report', async (request, response) => {
  try {
    const client = await loadClient(request.params.id);
    if (!client) {
      response.status(404).json({ error: 'Client not found' });
      return;
    }
    if (!client.trigger_url) {
      response.status(400).json({ error: 'This client has no "send now" URL set up' });
      return;
    }
    const result = await triggerReport(client.trigger_url, client.trigger_secret);
    console.log(`[ops] Send-now for ${client.slug}: ${result.ok ? 'ok' : 'failed'} (${result.status_code ?? 'no response'})`);
    response.status(result.ok ? 200 : 502).json({ result, ...(result.ok ? {} : { error: `Client system said: ${result.message}` }) });
  } catch (error: any) {
    response.status(500).json({ error: 'Failed to request report', detail: error.message });
  }
});

// GET /v1/admin/ops/issues
opsRouter.get('/issues', async (_request, response) => {
  const { data, error } = await supabaseAdmin
    .from('ops_issues')
    .select(ISSUE_COLUMNS)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error) {
    response.status(500).json({ error: 'Failed to list issues', detail: error.message });
    return;
  }
  response.json({ issues: sortIssues((data ?? []) as IssueRow[]) });
});

function doneAtFor(status: string | undefined) {
  if (status === undefined) return {};
  return { done_at: status === 'done' ? new Date().toISOString() : null };
}

// POST /v1/admin/ops/issues
opsRouter.post('/issues', async (request, response) => {
  const parsed = issueSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }
  const { data, error } = await supabaseAdmin
    .from('ops_issues')
    .insert({ ...parsed.data, ...doneAtFor(parsed.data.status) })
    .select(ISSUE_COLUMNS)
    .single();
  if (error) {
    response.status(500).json({ error: 'Failed to create issue', detail: error.message });
    return;
  }
  response.status(201).json({ issue: data });
});

// PATCH /v1/admin/ops/issues/:id
opsRouter.patch('/issues/:id', async (request, response) => {
  const parsed = issueSchema.partial().safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Invalid payload', issues: parsed.error.flatten() });
    return;
  }
  const { data, error } = await supabaseAdmin
    .from('ops_issues')
    .update({ ...parsed.data, ...doneAtFor(parsed.data.status), updated_at: new Date().toISOString() })
    .eq('id', request.params.id)
    .select(ISSUE_COLUMNS)
    .maybeSingle();
  if (error) {
    response.status(500).json({ error: 'Failed to update issue', detail: error.message });
    return;
  }
  if (!data) {
    response.status(404).json({ error: 'Issue not found' });
    return;
  }
  response.json({ issue: data });
});

// DELETE /v1/admin/ops/issues/:id
opsRouter.delete('/issues/:id', async (request, response) => {
  const { data, error } = await supabaseAdmin.from('ops_issues').delete().eq('id', request.params.id).select('id').maybeSingle();
  if (error) {
    response.status(500).json({ error: 'Failed to delete issue', detail: error.message });
    return;
  }
  if (!data) {
    response.status(404).json({ error: 'Issue not found' });
    return;
  }
  response.json({ ok: true });
});
