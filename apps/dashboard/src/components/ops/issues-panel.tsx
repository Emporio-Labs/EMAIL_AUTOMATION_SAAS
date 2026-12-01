"use client";

import { useState } from "react";
import { PRIORITY_TONE, STATUS_LABEL, TONE_CLASS, formatIstDate, type IssuePriority, type IssueStatus, type OpsIssue } from "@/lib/ops";

const input =
  "rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-accent-dark";

export type NewIssue = { title: string; client_id: string; priority: IssuePriority; due_date: string; details: string };

function isOverdue(issue: OpsIssue, today: string) {
  return issue.status !== "done" && issue.due_date !== null && issue.due_date < today;
}

/** The YUGAAS to-do list: add, move through open → in progress → done, delete. */
export function IssuesPanel({
  issues,
  clients,
  loading,
  error,
  onCreate,
  onUpdate,
  onDelete,
}: {
  issues: OpsIssue[];
  clients: { id: string; name: string }[];
  loading: boolean;
  error: string | null;
  onCreate: (issue: NewIssue) => Promise<boolean>;
  onUpdate: (id: string, patch: Partial<OpsIssue>) => void;
  onDelete: (issue: OpsIssue) => void;
}) {
  const [draft, setDraft] = useState<NewIssue>({ title: "", client_id: "", priority: "normal", due_date: "", details: "" });
  const [adding, setAdding] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [filterClient, setFilterClient] = useState("");
  const clientName = new Map(clients.map((c) => [c.id, c.name]));
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());

  const visible = issues.filter(
    (i) => (showDone || i.status !== "done") && (!filterClient || (filterClient === "none" ? !i.client_id : i.client_id === filterClient)),
  );
  const doneCount = issues.filter((i) => i.status === "done").length;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.title.trim() || adding) return;
    setAdding(true);
    const ok = await onCreate(draft);
    setAdding(false);
    if (ok) setDraft({ title: "", client_id: draft.client_id, priority: "normal", due_date: "", details: "" });
  }

  return (
    <section className="flex flex-col gap-4 rounded-3xl border border-border bg-surface px-6 py-6 card-shadow">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-2xl text-foreground">Issues</h2>
          <p className="text-sm text-muted">Things to fix or follow up for each client.</p>
        </div>
        <div className="flex items-center gap-3 text-xs">
          <select className={input} value={filterClient} onChange={(e) => setFilterClient(e.target.value)} aria-label="Filter by client">
            <option value="">All clients</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
            <option value="none">General</option>
          </select>
          <label className="flex items-center gap-2 text-muted">
            <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} />
            Show done ({doneCount})
          </label>
        </div>
      </div>

      <form onSubmit={submit} className="grid grid-cols-1 gap-2 rounded-2xl border border-border bg-surface-muted p-3 md:grid-cols-[1fr_170px_120px_150px_auto]">
        <input
          className={input}
          placeholder="New issue, e.g. FitFlix report bounced — check address"
          maxLength={200}
          value={draft.title}
          onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          aria-label="Issue title"
        />
        <select className={input} value={draft.client_id} onChange={(e) => setDraft({ ...draft, client_id: e.target.value })} aria-label="Client">
          <option value="">General</option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select
          className={input}
          value={draft.priority}
          onChange={(e) => setDraft({ ...draft, priority: e.target.value as IssuePriority })}
          aria-label="Priority"
        >
          <option value="urgent">Urgent</option>
          <option value="high">High</option>
          <option value="normal">Normal</option>
          <option value="low">Low</option>
        </select>
        <input type="date" className={input} value={draft.due_date} onChange={(e) => setDraft({ ...draft, due_date: e.target.value })} aria-label="Due date" />
        <button
          type="submit"
          disabled={adding || !draft.title.trim()}
          className="rounded-full bg-foreground px-5 py-2 text-sm font-semibold text-background hover:opacity-90 disabled:opacity-40"
        >
          {adding ? "Adding…" : "Add"}
        </button>
      </form>

      {error ? <p className="rounded-xl bg-[#fde8e8] px-3 py-2 text-sm text-[#b42318]">{error}</p> : null}

      {loading && issues.length === 0 ? (
        <p className="text-sm text-muted">Loading issues…</p>
      ) : visible.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted">Nothing open. 🎉</p>
      ) : (
        <ul className="divide-y divide-border">
          {visible.map((issue) => (
            <li key={issue.id} className="flex flex-wrap items-center gap-3 py-3">
              <input
                type="checkbox"
                checked={issue.status === "done"}
                onChange={(e) => onUpdate(issue.id, { status: e.target.checked ? "done" : "open" })}
                aria-label={`Mark "${issue.title}" done`}
                className="h-4 w-4"
              />
              <div className="min-w-0 flex-1">
                <p className={`text-sm font-medium ${issue.status === "done" ? "text-muted line-through" : "text-foreground"}`}>{issue.title}</p>
                <p className="text-xs text-muted">
                  {issue.client_id ? clientName.get(issue.client_id) ?? "Removed client" : "General"} · added {formatIstDate(issue.created_at)}
                  {issue.due_date ? (
                    <span className={isOverdue(issue, today) ? "font-semibold text-[#b42318]" : ""}>
                      {" "}
                      · due {formatIstDate(`${issue.due_date}T12:00:00+05:30`)}
                      {isOverdue(issue, today) ? " (overdue)" : ""}
                    </span>
                  ) : null}
                  {issue.done_at ? ` · done ${formatIstDate(issue.done_at)}` : ""}
                </p>
              </div>
              <span className={`rounded-full px-3 py-1 text-xs font-semibold capitalize ${TONE_CLASS[PRIORITY_TONE[issue.priority]]}`}>{issue.priority}</span>
              <select
                className={`${input} py-1 text-xs`}
                value={issue.status}
                onChange={(e) => onUpdate(issue.id, { status: e.target.value as IssueStatus })}
                aria-label="Status"
              >
                {(Object.keys(STATUS_LABEL) as IssueStatus[]).map((s) => (
                  <option key={s} value={s}>
                    {STATUS_LABEL[s]}
                  </option>
                ))}
              </select>
              <button onClick={() => onDelete(issue)} className="text-xs text-muted hover:text-[#b42318]" aria-label={`Delete "${issue.title}"`}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
