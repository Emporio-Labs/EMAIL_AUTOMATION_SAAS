/**
 * ops.ts
 *
 * Pure logic for the YUGAAS operations dashboard: when each client's report is
 * due, whether it went out, and how its system's health checks look. No
 * database access here, so it can be tested directly.
 */

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30, no daylight saving
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/** A report sent up to this long before its slot still counts for that slot. */
export const REPORT_EARLY_MS = 6 * 60 * 60 * 1000;
/** After the slot, wait this long before calling a report missed. */
export const REPORT_GRACE_MS = 2 * 60 * 60 * 1000;
/** A health check older than this means the checker isn't running. */
export const HEALTH_STALE_MS = 20 * 60 * 1000;

export const REPORT_KIND = 'weekly-report';

export type OpsClient = {
  id: string;
  slug: string;
  reports_enabled: boolean;
  report_from_email: string | null;
  report_weekday: number;
  report_time: string;
};

export type ReportEmail = {
  job_id: string;
  status: string;
  from_email: string | null;
  to_email: string | null;
  subject: string | null;
  tags: Record<string, string> | null;
  created_at: string;
  delivered_at?: string | null;
  opened_at?: string | null;
  open_count?: number | null;
  failed_at?: string | null;
  bounced_at?: string | null;
  failure_reason?: string | null;
};

export type ReportOutcome = 'opened' | 'delivered' | 'sent' | 'queued' | 'failed';
export type ReportState = ReportOutcome | 'due' | 'missed' | 'not_set_up';
export type PeriodState = ReportOutcome | 'missed' | 'untracked';

export type ReportPeriod = {
  due_at: string;
  state: PeriodState;
  email: ReportEmail | null;
};

export type ReportSummary = {
  state: ReportState;
  last_due_at: string | null;
  next_due_at: string | null;
  latest: ReportEmail | null;
  history: ReportPeriod[]; // newest first
};

export type HealthCheck = {
  checked_at: string;
  ok: boolean;
  status_code: number | null;
  response_ms: number | null;
  error: string | null;
};

export type HealthState = 'up' | 'down' | 'stale' | 'not_set_up';

export type HealthSummary = {
  state: HealthState;
  latest: HealthCheck | null;
  uptime_24h: number | null; // 0..1
  avg_response_ms: number | null;
  down_since: string | null;
  last_failure_at: string | null;
  checks_24h: number;
};

export type Alert = { level: 'alert' | 'warn'; message: string };

// ── Schedule ─────────────────────────────────────────────────────────────────

function parseTime(hhmm: string): { hours: number; minutes: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!match) return { hours: 9, minutes: 0 };
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

/** The most recent report slot at or before `now` (weekday 0 = Sunday, time in IST). */
export function lastDueAt(now: Date, weekday: number, time: string): Date {
  const { hours, minutes } = parseTime(time);
  // Shift to IST and read the UTC fields as IST wall-clock fields.
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const daysBack = (ist.getUTCDay() - weekday + 7) % 7;
  const slotIst = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysBack, hours, minutes);
  let slot = slotIst - IST_OFFSET_MS;
  if (slot > now.getTime()) slot -= WEEK_MS;
  return new Date(slot);
}

export function nextDueAt(now: Date, weekday: number, time: string): Date {
  return new Date(lastDueAt(now, weekday, time).getTime() + WEEK_MS);
}

// ── Emails → clients ─────────────────────────────────────────────────────────

/**
 * Which client sent this report email. A `client` tag wins. Untagged email is
 * matched by sender, but only when exactly one client uses that sender, since
 * several clients may share reports@yugaas.in.
 */
export function matchEmailToClient<C extends OpsClient>(email: ReportEmail, clients: C[]): C | null {
  const tags = email.tags ?? {};
  if (tags.kind && tags.kind !== REPORT_KIND) return null;

  if (tags.client) {
    return clients.find((c) => c.slug === tags.client) ?? null;
  }

  const from = email.from_email?.trim().toLowerCase();
  if (!from) return null;
  const bySender = clients.filter((c) => c.report_from_email?.trim().toLowerCase() === from);
  return bySender.length === 1 ? bySender[0] : null;
}

export function emailOutcome(email: ReportEmail): ReportOutcome {
  switch (email.status) {
    case 'failed':
    case 'bounced':
    case 'complained':
      return 'failed';
    case 'delivered':
      return email.opened_at || (email.open_count ?? 0) > 0 ? 'opened' : 'delivered';
    case 'sent':
      return email.opened_at ? 'opened' : 'sent';
    default:
      return 'queued';
  }
}

const OUTCOME_RANK: Record<ReportOutcome, number> = { opened: 4, delivered: 3, sent: 2, queued: 1, failed: 0 };

/** Of several emails for one slot (e.g. a failed send and a resend), the one that got furthest. */
function bestEmail(emails: ReportEmail[]): ReportEmail | null {
  let best: ReportEmail | null = null;
  for (const email of emails) {
    if (!best) {
      best = email;
      continue;
    }
    const a = OUTCOME_RANK[emailOutcome(email)];
    const b = OUTCOME_RANK[emailOutcome(best)];
    if (a > b || (a === b && email.created_at > best.created_at)) best = email;
  }
  return best;
}

// ── Report summary ───────────────────────────────────────────────────────────

/**
 * Report status for one client: the current slot and the `weeks` before it.
 * Slots before the first report ever seen are "untracked", so a client that
 * started last week doesn't show months of misses.
 */
export function summariseReports(client: OpsClient, emails: ReportEmail[], now: Date, weeks = 8): ReportSummary {
  const sorted = [...emails].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  const latest = sorted[0] ?? null;

  if (!client.reports_enabled) {
    return { state: 'not_set_up', last_due_at: null, next_due_at: null, latest, history: [] };
  }

  const last = lastDueAt(now, client.report_weekday, client.report_time);
  const firstSeen = sorted.length ? new Date(sorted[sorted.length - 1].created_at).getTime() : null;

  const history: ReportPeriod[] = [];
  for (let i = 0; i < weeks; i++) {
    const due = last.getTime() - i * WEEK_MS;
    const start = due - REPORT_EARLY_MS;
    const end = due + WEEK_MS - REPORT_EARLY_MS;
    const inSlot = sorted.filter((e) => {
      const t = new Date(e.created_at).getTime();
      return t >= start && t < end;
    });
    const email = bestEmail(inSlot);
    let state: PeriodState;
    if (email) state = emailOutcome(email);
    else if (i === 0 || (firstSeen !== null && firstSeen < start)) state = 'missed';
    else state = 'untracked';
    history.push({ due_at: new Date(due).toISOString(), state, email });
  }

  const current = history[0];
  let state: ReportState = current.state === 'untracked' ? 'missed' : current.state;
  if (state === 'missed' && now.getTime() < last.getTime() + REPORT_GRACE_MS) state = 'due';

  return {
    state,
    last_due_at: last.toISOString(),
    next_due_at: new Date(last.getTime() + WEEK_MS).toISOString(),
    latest,
    history,
  };
}

// ── Health summary ───────────────────────────────────────────────────────────

export function summariseHealth(checks: HealthCheck[], now: Date, hasUrl: boolean): HealthSummary {
  const sorted = [...checks].sort((a, b) => (a.checked_at < b.checked_at ? 1 : -1));
  const latest = sorted[0] ?? null;
  const since = now.getTime() - DAY_MS;
  const recent = sorted.filter((c) => new Date(c.checked_at).getTime() >= since);
  const okRecent = recent.filter((c) => c.ok);
  const timed = okRecent.filter((c) => c.response_ms !== null);

  let downSince: string | null = null;
  if (latest && !latest.ok) {
    for (const check of sorted) {
      if (check.ok) break;
      downSince = check.checked_at;
    }
  }

  let state: HealthState;
  if (!hasUrl) state = 'not_set_up';
  else if (!latest || now.getTime() - new Date(latest.checked_at).getTime() > HEALTH_STALE_MS) state = 'stale';
  else state = latest.ok ? 'up' : 'down';

  return {
    state,
    latest,
    uptime_24h: recent.length ? okRecent.length / recent.length : null,
    avg_response_ms: timed.length
      ? Math.round(timed.reduce((sum, c) => sum + (c.response_ms ?? 0), 0) / timed.length)
      : null,
    down_since: downSince,
    last_failure_at: sorted.find((c) => !c.ok)?.checked_at ?? null,
    checks_24h: recent.length,
  };
}

// ── Alerts ───────────────────────────────────────────────────────────────────

export function clientAlerts(report: ReportSummary, health: HealthSummary): Alert[] {
  const alerts: Alert[] = [];
  if (report.state === 'missed') alerts.push({ level: 'alert', message: 'This week’s report did not go out' });
  if (report.state === 'failed') {
    const reason = report.history[0]?.email?.failure_reason;
    alerts.push({ level: 'alert', message: `This week’s report failed${reason ? `: ${reason}` : ''}` });
  }
  if (health.state === 'down') alerts.push({ level: 'alert', message: 'System is down' });
  if (health.state === 'stale') alerts.push({ level: 'warn', message: 'No recent health check' });
  if (health.state === 'up' && health.uptime_24h !== null && health.uptime_24h < 0.99) {
    alerts.push({ level: 'warn', message: `Up ${(health.uptime_24h * 100).toFixed(1)}% in the last 24h` });
  }
  return alerts;
}

// ── Network calls (fetch is injectable for tests) ────────────────────────────

export type ProbeResult = { ok: boolean; status_code: number | null; response_ms: number | null; error: string | null };

export async function probeUrl(url: string, timeoutMs = 10_000, fetchImpl: typeof fetch = fetch): Promise<ProbeResult> {
  const started = Date.now();
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': 'SwayamMail-Ops-HealthCheck/1.0' },
    });
    // Drain the body so the connection is released.
    await response.arrayBuffer().catch(() => undefined);
    const ms = Date.now() - started;
    const ok = response.status >= 200 && response.status < 400;
    return { ok, status_code: response.status, response_ms: ms, error: ok ? null : `HTTP ${response.status}` };
  } catch (err) {
    const error = err as Error;
    const message = error.name === 'TimeoutError' ? `Timed out after ${timeoutMs / 1000}s` : error.message;
    return { ok: false, status_code: null, response_ms: null, error: message.slice(0, 300) };
  }
}

export type TriggerResult = { ok: boolean; status_code: number | null; message: string };

/** Ask a client system to send its report now. */
export async function triggerReport(
  url: string,
  secret: string | null,
  timeoutMs = 30_000,
  fetchImpl: typeof fetch = fetch,
): Promise<TriggerResult> {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'SwayamMail-Ops/1.0' };
    if (secret) headers.Authorization = `Bearer ${secret}`;
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ source: 'swayammail-ops', requested_at: new Date().toISOString() }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = (await response.text().catch(() => '')).slice(0, 300);
    return {
      ok: response.ok,
      status_code: response.status,
      message: response.ok ? text || 'Report requested' : `HTTP ${response.status}${text ? `: ${text}` : ''}`,
    };
  } catch (err) {
    const error = err as Error;
    const message = error.name === 'TimeoutError' ? `Timed out after ${timeoutMs / 1000}s` : error.message;
    return { ok: false, status_code: null, message: message.slice(0, 300) };
  }
}
