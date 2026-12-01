// Run with: npm test
// Operations dashboard logic: report schedule, missed/failed reports, matching
// emails to clients, health summaries and the outbound health/trigger calls.
Object.assign(process.env, {
  SUPABASE_URL: 'http://localhost:54321',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'service',
  SQS_QUEUE_URL: 'http://localhost:9324/queue/test',
  INTERNAL_KEY: 'x'.repeat(32),
  PLATFORM_FROM_EMAIL: 'noreply@example.com',
  PLATFORM_FROM_NAME: 'Test',
  BASE_URL: 'http://localhost:3000',
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  clientAlerts,
  emailOutcome,
  lastDueAt,
  matchEmailToClient,
  nextDueAt,
  probeUrl,
  summariseHealth,
  summariseReports,
  triggerReport,
  type OpsClient,
  type ReportEmail,
} from '../src/lib/ops';

const cafe: OpsClient = {
  id: 'c1',
  slug: 'chapter5',
  reports_enabled: true,
  report_from_email: 'reports@yugaas.in',
  report_weekday: 1, // Monday
  report_time: '09:00',
};

function email(partial: Partial<ReportEmail>): ReportEmail {
  return {
    job_id: Math.random().toString(36).slice(2),
    status: 'delivered',
    from_email: 'reports@yugaas.in',
    to_email: 'owner@example.com',
    subject: 'Weekly report',
    tags: { kind: 'weekly-report', client: 'chapter5' },
    created_at: '2026-11-30T03:30:05Z',
    ...partial,
  };
}

// ── Schedule ─────────────────────────────────────────────────────────────────

test('lastDueAt: Monday 09:00 IST is 03:30 UTC', () => {
  // Tuesday 1 Dec 2026, 15:00 IST
  const now = new Date('2026-12-01T09:30:00Z');
  assert.equal(lastDueAt(now, 1, '09:00').toISOString(), '2026-11-30T03:30:00.000Z');
  assert.equal(nextDueAt(now, 1, '09:00').toISOString(), '2026-12-07T03:30:00.000Z');
});

test('lastDueAt: before the slot on the day itself goes back a week', () => {
  // Monday 7 Dec 2026, 08:59 IST
  const now = new Date('2026-12-07T03:29:00Z');
  assert.equal(lastDueAt(now, 1, '09:00').toISOString(), '2026-11-30T03:30:00.000Z');
  // ...and exactly at the slot it is that slot
  assert.equal(lastDueAt(new Date('2026-12-07T03:30:00Z'), 1, '09:00').toISOString(), '2026-12-07T03:30:00.000Z');
});

test('lastDueAt: IST date differs from UTC date late in the evening', () => {
  // Sunday 6 Dec 2026 20:00 UTC = Monday 7 Dec 01:30 IST; a Monday 01:00 IST slot has just passed
  const now = new Date('2026-12-06T20:00:00Z');
  assert.equal(lastDueAt(now, 1, '01:00').toISOString(), '2026-12-06T19:30:00.000Z');
});

// ── Matching ─────────────────────────────────────────────────────────────────

test('matchEmailToClient: tag wins, sender used only when it is unambiguous', () => {
  const fitflix: OpsClient = { ...cafe, id: 'c2', slug: 'fitflix', report_from_email: 'fitflix@yugaas.in' };
  const clients = [cafe, fitflix];

  assert.equal(matchEmailToClient(email({ tags: { client: 'fitflix' } }), clients)?.id, 'c2');
  assert.equal(matchEmailToClient(email({ tags: { kind: 'weekly-report' } }), clients)?.id, 'c1');
  assert.equal(matchEmailToClient(email({ tags: null, from_email: 'Reports@Yugaas.in' }), clients)?.id, 'c1');
  assert.equal(matchEmailToClient(email({ tags: { client: 'unknown' } }), clients), null);
  // Not a report
  assert.equal(matchEmailToClient(email({ tags: { kind: 'alert', client: 'chapter5' } }), clients), null);

  // Two clients on the same sender: untagged mail can't be attributed
  const shared = [cafe, { ...fitflix, report_from_email: 'reports@yugaas.in' }];
  assert.equal(matchEmailToClient(email({ tags: null }), shared), null);
  assert.equal(matchEmailToClient(email({ tags: { client: 'fitflix' } }), shared)?.id, 'c2');
});

test('emailOutcome maps worker statuses', () => {
  assert.equal(emailOutcome(email({ status: 'queued' })), 'queued');
  assert.equal(emailOutcome(email({ status: 'sent' })), 'sent');
  assert.equal(emailOutcome(email({ status: 'delivered' })), 'delivered');
  assert.equal(emailOutcome(email({ status: 'delivered', opened_at: '2026-11-30T05:00:00Z' })), 'opened');
  assert.equal(emailOutcome(email({ status: 'bounced' })), 'failed');
  assert.equal(emailOutcome(email({ status: 'complained' })), 'failed');
  assert.equal(emailOutcome(email({ status: 'failed' })), 'failed');
});

// ── Report summary ───────────────────────────────────────────────────────────

test('summariseReports: delivered this week, untracked before the first report', () => {
  const now = new Date('2026-12-01T09:30:00Z');
  const s = summariseReports(cafe, [email({})], now);
  assert.equal(s.state, 'delivered');
  assert.equal(s.last_due_at, '2026-11-30T03:30:00.000Z');
  assert.equal(s.history.length, 8);
  assert.equal(s.history[0].state, 'delivered');
  assert.ok(s.history.slice(1).every((p) => p.state === 'untracked'));
});

test('summariseReports: within the grace window it is "due", after it "missed"', () => {
  const lastWeek = email({ created_at: '2026-11-23T03:30:05Z' });
  assert.equal(summariseReports(cafe, [lastWeek], new Date('2026-11-30T04:00:00Z')).state, 'due');
  const missed = summariseReports(cafe, [lastWeek], new Date('2026-11-30T06:00:00Z'));
  assert.equal(missed.state, 'missed');
  assert.equal(missed.history[1].state, 'delivered');
});

test('summariseReports: a gap after reports started is a missed week', () => {
  const now = new Date('2026-12-01T09:30:00Z');
  const s = summariseReports(cafe, [email({}), email({ created_at: '2026-11-16T03:30:05Z' })], now);
  assert.deepEqual(
    s.history.slice(0, 4).map((p) => p.state),
    ['delivered', 'missed', 'delivered', 'untracked'],
  );
});

test('summariseReports: a resend after a failure counts as the week’s report', () => {
  const now = new Date('2026-12-01T09:30:00Z');
  const failed = email({ status: 'bounced', failure_reason: 'Mailbox full', created_at: '2026-11-30T03:30:05Z' });
  assert.equal(summariseReports(cafe, [failed], now).state, 'failed');
  const resent = email({ status: 'delivered', created_at: '2026-11-30T05:00:00Z' });
  assert.equal(summariseReports(cafe, [failed, resent], now).state, 'delivered');
});

test('summariseReports: an early send still counts for its slot', () => {
  const now = new Date('2026-12-01T09:30:00Z');
  const early = email({ created_at: '2026-11-30T01:00:00Z' }); // 06:30 IST
  assert.equal(summariseReports(cafe, [early], now).state, 'delivered');
});

test('summariseReports: reports not set up means no alerts', () => {
  const s = summariseReports({ ...cafe, reports_enabled: false }, [], new Date('2026-12-01T09:30:00Z'));
  assert.equal(s.state, 'not_set_up');
  assert.deepEqual(s.history, []);
  assert.deepEqual(clientAlerts(s, summariseHealth([], new Date(), false)), []);
});

// ── Health ───────────────────────────────────────────────────────────────────

test('summariseHealth: up with uptime and average response time', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  const checks = [
    { checked_at: '2026-12-01T09:55:00Z', ok: true, status_code: 200, response_ms: 100, error: null },
    { checked_at: '2026-12-01T09:50:00Z', ok: false, status_code: 502, response_ms: 50, error: 'HTTP 502' },
    { checked_at: '2026-12-01T09:45:00Z', ok: true, status_code: 200, response_ms: 300, error: null },
    { checked_at: '2026-11-29T09:45:00Z', ok: false, status_code: null, response_ms: null, error: 'old' },
  ];
  const h = summariseHealth(checks, now, true);
  assert.equal(h.state, 'up');
  assert.equal(h.checks_24h, 3);
  assert.equal(h.uptime_24h, 2 / 3);
  assert.equal(h.avg_response_ms, 200);
  assert.equal(h.last_failure_at, '2026-12-01T09:50:00Z');
  assert.equal(h.down_since, null);
  assert.deepEqual(clientAlerts({ state: 'delivered', last_due_at: null, next_due_at: null, latest: null, history: [] }, h), [
    { level: 'warn', message: 'Up 66.7% in the last 24h' },
  ]);
});

test('summariseHealth: down since the first failure in the current streak', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  const checks = [
    { checked_at: '2026-12-01T09:55:00Z', ok: false, status_code: null, response_ms: null, error: 'Timed out' },
    { checked_at: '2026-12-01T09:50:00Z', ok: false, status_code: 503, response_ms: 20, error: 'HTTP 503' },
    { checked_at: '2026-12-01T09:45:00Z', ok: true, status_code: 200, response_ms: 90, error: null },
  ];
  const h = summariseHealth(checks, now, true);
  assert.equal(h.state, 'down');
  assert.equal(h.down_since, '2026-12-01T09:50:00Z');
});

test('summariseHealth: no recent check is stale; no URL is not set up', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  const old = [{ checked_at: '2026-12-01T09:00:00Z', ok: true, status_code: 200, response_ms: 80, error: null }];
  assert.equal(summariseHealth(old, now, true).state, 'stale');
  assert.equal(summariseHealth([], now, true).state, 'stale');
  assert.equal(summariseHealth([], now, false).state, 'not_set_up');
});

// ── Network calls ────────────────────────────────────────────────────────────

async function withServer(handler: http.RequestListener, run: (base: string) => Promise<void>) {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(base);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('probeUrl: 2xx is up, 5xx is down, timeouts and refused connections are down', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/ok') res.writeHead(200).end('{"ok":true}');
      else if (req.url === '/slow') setTimeout(() => res.writeHead(200).end(), 500);
      else res.writeHead(503).end('down');
    },
    async (base) => {
      const up = await probeUrl(`${base}/ok`);
      assert.equal(up.ok, true);
      assert.equal(up.status_code, 200);
      assert.ok((up.response_ms ?? -1) >= 0);

      const down = await probeUrl(`${base}/fail`);
      assert.deepEqual([down.ok, down.status_code, down.error], [false, 503, 'HTTP 503']);

      const slow = await probeUrl(`${base}/slow`, 100);
      assert.equal(slow.ok, false);
      assert.match(slow.error ?? '', /Timed out/);
    },
  );
  const refused = await probeUrl('http://127.0.0.1:1/');
  assert.equal(refused.ok, false);
  assert.equal(refused.status_code, null);
});

test('triggerReport: POSTs with the bearer secret and reports failures', async () => {
  let seen: { method?: string; auth?: string; body: string } | null = null;
  await withServer(
    (req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen = { method: req.method, auth: req.headers.authorization, body };
        if (req.headers.authorization === 'Bearer s3cret-value') res.writeHead(202).end('queued');
        else res.writeHead(401).end('bad secret');
      });
    },
    async (base) => {
      const ok = await triggerReport(`${base}/send`, 's3cret-value');
      assert.deepEqual(ok, { ok: true, status_code: 202, message: 'queued' });
      assert.equal(seen!.method, 'POST');
      assert.equal(JSON.parse(seen!.body).source, 'swayammail-ops');

      const bad = await triggerReport(`${base}/send`, 'wrong-secret');
      assert.deepEqual(bad, { ok: false, status_code: 401, message: 'HTTP 401: bad secret' });
    },
  );
});

// ── Route helpers ────────────────────────────────────────────────────────────

test('reportEmailFilter builds a PostgREST or-filter from slugs and senders', async () => {
  const { reportEmailFilter } = await import('../src/routes/ops');
  assert.equal(
    reportEmailFilter([
      { slug: 'chapter5', report_from_email: 'Reports@yugaas.in' },
      { slug: 'fitflix', report_from_email: 'reports@yugaas.in' },
      { slug: 'aaayan', report_from_email: null },
    ]),
    'tags->>client.in.(chapter5,fitflix,aaayan),from_email.in.("reports@yugaas.in")',
  );
  assert.equal(reportEmailFilter([]), null);
});

test('sortIssues: unfinished first, then priority, then due date', async () => {
  const { sortIssues } = await import('../src/routes/ops');
  const base = { created_at: '2026-12-01T00:00:00Z', due_date: null };
  const sorted = sortIssues([
    { ...base, id: 'done', status: 'done', priority: 'urgent' },
    { ...base, id: 'low', status: 'open', priority: 'low' },
    { ...base, id: 'high-later', status: 'open', priority: 'high', due_date: '2026-12-20' },
    { ...base, id: 'high-soon', status: 'open', priority: 'high', due_date: '2026-12-05' },
    { ...base, id: 'doing', status: 'in_progress', priority: 'normal' },
  ] as const as any[]);
  assert.deepEqual(sorted.map((i) => i.id), ['doing', 'high-soon', 'high-later', 'low', 'done']);
});

test('clientSchema: blank optional fields become null, bad URLs are rejected', async () => {
  const { clientSchema } = await import('../src/routes/ops');
  const ok = clientSchema.parse({ name: 'FitFlix', slug: 'FitFlix', health_url: '', trigger_secret: '' });
  assert.equal(ok.slug, 'fitflix');
  assert.equal(ok.health_url, null);
  assert.equal(ok.trigger_secret, null);
  assert.equal(clientSchema.safeParse({ name: 'X', slug: 'x', health_url: 'ftp://x.example' }).success, false);
  assert.equal(clientSchema.safeParse({ name: 'X', slug: 'x', report_time: '9:00' }).success, false);
});
