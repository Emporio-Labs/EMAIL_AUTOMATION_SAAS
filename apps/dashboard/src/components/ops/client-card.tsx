"use client";

import {
  HEALTH_LABEL,
  REPORT_LABEL,
  TONE_CLASS,
  TONE_SWATCH,
  WEEKDAYS,
  formatIst,
  formatIstDate,
  healthTone,
  reportTone,
  timeAgo,
  type OpsClient,
} from "@/lib/ops";

function Pill({ tone, children }: { tone: keyof typeof TONE_CLASS; children: React.ReactNode }) {
  return <span className={`rounded-full px-3 py-1 text-xs font-semibold ${TONE_CLASS[tone]}`}>{children}</span>;
}

export function ClientCard({
  client,
  busy,
  onCheckHealth,
  onSendNow,
  onEdit,
}: {
  client: OpsClient;
  busy: string | null;
  onCheckHealth: () => void;
  onSendNow: () => void;
  onEdit: () => void;
}) {
  const { report, health } = client;
  const hasAlert = client.alerts.some((a) => a.level === "alert");
  const hasWarn = client.alerts.length > 0;
  const monitored = report.state !== "not_set_up" || health.state !== "not_set_up";
  const status = !client.active || !monitored ? "off" : hasAlert ? "bad" : hasWarn ? "warn" : "good";
  const latestEmail = report.history[0]?.email ?? report.latest;
  // Oldest week on the left.
  const weeks = [...report.history].reverse();
  const checks = [...client.recent_checks].reverse();
  const maxMs = Math.max(1, ...checks.map((c) => c.response_ms ?? 0));

  return (
    <article
      className={`flex flex-col gap-5 rounded-3xl border bg-surface px-6 py-6 card-shadow ${
        status === "bad" ? "border-[#f3b4b4]" : "border-border"
      } ${client.active ? "" : "opacity-60"}`}
    >
      <header className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className={`h-3 w-3 shrink-0 rounded-full ${TONE_SWATCH[status]}`} aria-hidden />
          <div>
            <h3 className="font-display text-xl text-foreground">{client.name}</h3>
            <p className="text-xs text-muted">
              tag <code className="rounded bg-surface-muted px-1.5 py-0.5">client: {client.slug}</code>
              {!client.active ? " · paused" : ""}
              {client.open_issues ? ` · ${client.open_issues} open issue${client.open_issues > 1 ? "s" : ""}` : ""}
            </p>
          </div>
        </div>
        <button
          onClick={onEdit}
          className="rounded-full border border-border px-3 py-1.5 text-xs font-semibold text-foreground transition hover:bg-surface-muted"
        >
          Settings
        </button>
      </header>

      {client.alerts.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {client.alerts.map((a) => (
            <li
              key={a.message}
              className={`rounded-xl px-3 py-2 text-sm font-medium ${a.level === "alert" ? TONE_CLASS.bad : TONE_CLASS.warn}`}
            >
              {a.message}
            </li>
          ))}
        </ul>
      )}

      {/* Weekly report */}
      <section className="flex flex-col gap-3 rounded-2xl border border-border bg-surface-muted px-4 py-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-muted">Weekly report</p>
          <Pill tone={reportTone(report.state)}>{REPORT_LABEL[report.state]}</Pill>
        </div>

        {report.state === "not_set_up" ? (
          <p className="text-sm text-muted">
            No report automation yet. When it&apos;s built, send with tags{" "}
            <code className="rounded bg-surface px-1.5 py-0.5">{`{ kind: "weekly-report", client: "${client.slug}" }`}</code> and
            turn reports on in Settings.
          </p>
        ) : (
          <>
            <p className="text-sm text-muted">
              Every {WEEKDAYS[client.report_weekday]} {client.report_time} IST · last due {formatIst(report.last_due_at)} · next{" "}
              {formatIst(report.next_due_at)}
            </p>
            {latestEmail ? (
              <div className="text-sm text-foreground">
                <p className="truncate font-medium" title={latestEmail.subject ?? ""}>
                  {latestEmail.subject ?? "(no subject)"}
                </p>
                <p className="text-xs text-muted">
                  to {latestEmail.to_email ?? "—"} · sent {formatIst(latestEmail.created_at)}
                  {latestEmail.opened_at ? ` · opened ${formatIst(latestEmail.opened_at)}` : ""}
                </p>
                {latestEmail.failure_reason ? (
                  <p className="mt-1 text-xs text-[#b42318]">Failure: {latestEmail.failure_reason}</p>
                ) : null}
              </div>
            ) : (
              <p className="text-sm text-muted">No report email seen yet.</p>
            )}
            <div>
              <div className="flex gap-1.5" role="list" aria-label="Last 8 weeks">
                {weeks.map((w) => (
                  <div
                    key={w.due_at}
                    role="listitem"
                    title={`${formatIstDate(w.due_at)}: ${REPORT_LABEL[w.state]}${w.email?.failure_reason ? ` (${w.email.failure_reason})` : ""}`}
                    className={`h-6 flex-1 rounded-md ${TONE_SWATCH[reportTone(w.state)]}`}
                  />
                ))}
              </div>
              <div className="mt-1 flex justify-between text-[11px] text-muted">
                <span>{formatIstDate(weeks[0]?.due_at)}</span>
                <span>this week</span>
              </div>
            </div>
          </>
        )}
      </section>

      {/* System health */}
      <section className="flex flex-col gap-3 rounded-2xl border border-border bg-surface-muted px-4 py-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-muted">System health</p>
          <Pill tone={healthTone(health.state)}>{HEALTH_LABEL[health.state]}</Pill>
        </div>
        {health.state === "not_set_up" ? (
          <p className="text-sm text-muted">Add a health URL in Settings to check this system every 5 minutes.</p>
        ) : (
          <>
            <dl className="grid grid-cols-3 gap-3 text-sm">
              <div>
                <dt className="text-xs text-muted">Uptime 24h</dt>
                <dd className="font-semibold text-foreground">
                  {health.uptime_24h === null ? "—" : `${(health.uptime_24h * 100).toFixed(health.uptime_24h === 1 ? 0 : 1)}%`}
                </dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Avg response</dt>
                <dd className="font-semibold text-foreground">{health.avg_response_ms === null ? "—" : `${health.avg_response_ms} ms`}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Last check</dt>
                <dd className="font-semibold text-foreground">{timeAgo(health.latest?.checked_at)}</dd>
              </div>
            </dl>
            {health.down_since ? (
              <p className="text-xs text-[#b42318]">
                Down since {formatIst(health.down_since)}
                {health.latest?.error ? ` · ${health.latest.error}` : ""}
              </p>
            ) : health.last_failure_at ? (
              <p className="text-xs text-muted">Last failure {formatIst(health.last_failure_at)}</p>
            ) : null}
            {checks.length > 1 && (
              <div className="flex h-8 items-end justify-end gap-[2px] overflow-hidden" aria-label="Recent checks (last 4 hours)">
                {checks.map((c) => (
                  <div
                    key={c.checked_at}
                    title={`${formatIst(c.checked_at)}: ${c.ok ? `${c.response_ms ?? "?"} ms` : "failed"}`}
                    className={`w-1.5 shrink-0 rounded-sm ${c.ok ? "bg-[#7fd8b5]" : "bg-[#d64545]"}`}
                    style={{ height: c.ok ? `${Math.max(15, ((c.response_ms ?? 0) / maxMs) * 100)}%` : "100%" }}
                  />
                ))}
              </div>
            )}
            <p className="truncate text-[11px] text-muted" title={client.health_url ?? ""}>
              {client.health_url}
            </p>
          </>
        )}
      </section>

      <footer className="flex flex-wrap gap-2">
        <button
          onClick={onCheckHealth}
          disabled={!client.health_url || busy !== null}
          className="rounded-full border border-border px-4 py-2 text-xs font-semibold text-foreground transition hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy === "health" ? "Checking…" : "Check now"}
        </button>
        <button
          onClick={onSendNow}
          disabled={!client.trigger_url || busy !== null}
          title={client.trigger_url ? "Ask the client system to send its report now" : "Add a send-now URL in Settings first"}
          className="rounded-full bg-foreground px-4 py-2 text-xs font-semibold text-background transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {busy === "send" ? "Requesting…" : "Send report now"}
        </button>
      </footer>
      {client.notes ? <p className="-mt-2 text-xs text-muted">{client.notes}</p> : null}
    </article>
  );
}
