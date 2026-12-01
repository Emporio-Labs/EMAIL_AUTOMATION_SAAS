"use client";

import { useState } from "react";
import { WEEKDAYS, type OpsClient } from "@/lib/ops";

export type ClientPayload = {
  name: string;
  slug: string;
  active: boolean;
  sort_order: number;
  reports_enabled: boolean;
  report_from_email: string;
  report_weekday: number;
  report_time: string;
  report_recipient: string;
  health_url: string;
  trigger_url: string;
  trigger_secret?: string;
  notes: string;
};

const input =
  "w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm text-foreground outline-none focus:border-accent-dark";
const label = "flex flex-col gap-1 text-xs font-semibold text-muted";

/** Create or edit an ops client. Blank fields are cleared; the secret is kept unless retyped. */
export function ClientForm({
  client,
  saving,
  error,
  onSave,
  onDelete,
  onCancel,
}: {
  client: OpsClient | null;
  saving: boolean;
  error: string | null;
  onSave: (payload: ClientPayload) => void;
  onDelete?: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<ClientPayload>({
    name: client?.name ?? "",
    slug: client?.slug ?? "",
    active: client?.active ?? true,
    sort_order: client?.sort_order ?? 10,
    reports_enabled: client?.reports_enabled ?? false,
    report_from_email: client?.report_from_email ?? "",
    report_weekday: client?.report_weekday ?? 1,
    report_time: client?.report_time ?? "09:00",
    report_recipient: client?.report_recipient ?? "",
    health_url: client?.health_url ?? "",
    trigger_url: client?.trigger_url ?? "",
    notes: client?.notes ?? "",
  });
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);

  function set<K extends keyof ClientPayload>(key: K, value: ClientPayload[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const payload: ClientPayload = { ...form };
    if (clearSecret) payload.trigger_secret = "";
    else if (secret) payload.trigger_secret = secret;
    onSave(payload);
  }

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/30 px-4 py-10" role="dialog" aria-modal>
      <form onSubmit={submit} className="flex w-full max-w-2xl flex-col gap-5 rounded-3xl border border-border bg-surface px-6 py-6 card-shadow">
        <h2 className="font-display text-2xl text-foreground">{client ? `${client.name} settings` : "Add client"}</h2>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <label className={label}>
            Name
            <input className={input} required value={form.name} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label className={label}>
            Client tag (tags.client)
            <input
              className={input}
              required
              pattern="[a-z0-9][a-z0-9\-]{0,49}"
              title="Lowercase letters, numbers and dashes"
              value={form.slug}
              onChange={(e) => set("slug", e.target.value.toLowerCase())}
            />
          </label>
        </div>

        <fieldset className="flex flex-col gap-3 rounded-2xl border border-border px-4 py-4">
          <legend className="px-1 text-xs font-semibold uppercase tracking-[0.16em] text-muted">Weekly report</legend>
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input type="checkbox" checked={form.reports_enabled} onChange={(e) => set("reports_enabled", e.target.checked)} />
            Reports are set up (alert me when one is missed or fails)
          </label>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className={label}>
              Day
              <select className={input} value={form.report_weekday} onChange={(e) => set("report_weekday", Number(e.target.value))}>
                {WEEKDAYS.map((d, i) => (
                  <option key={d} value={i}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <label className={label}>
              Time (IST)
              <input type="time" className={input} required value={form.report_time} onChange={(e) => set("report_time", e.target.value)} />
            </label>
            <label className={label}>
              Goes to
              <input className={input} placeholder="owner@client.com" value={form.report_recipient} onChange={(e) => set("report_recipient", e.target.value)} />
            </label>
          </div>
          <label className={label}>
            Sender, for emails sent without a client tag
            <input
              type="email"
              className={input}
              placeholder="reports@yugaas.in"
              value={form.report_from_email}
              onChange={(e) => set("report_from_email", e.target.value)}
            />
            <span className="font-normal">Only used when no other client has the same sender. Tagged emails always match.</span>
          </label>
        </fieldset>

        <fieldset className="flex flex-col gap-3 rounded-2xl border border-border px-4 py-4">
          <legend className="px-1 text-xs font-semibold uppercase tracking-[0.16em] text-muted">System</legend>
          <label className={label}>
            Health URL (checked every 5 minutes; 2xx/3xx = up)
            <input type="url" className={input} placeholder="https://app.client.com/health" value={form.health_url} onChange={(e) => set("health_url", e.target.value)} />
          </label>
          <label className={label}>
            Send-now URL (POSTed by the &quot;Send report now&quot; button)
            <input type="url" className={input} placeholder="https://app.client.com/api/reports/send-now" value={form.trigger_url} onChange={(e) => set("trigger_url", e.target.value)} />
          </label>
          <label className={label}>
            Send-now secret (sent as Authorization: Bearer …)
            <input
              type="password"
              autoComplete="new-password"
              className={input}
              placeholder={client?.has_trigger_secret ? "Saved — leave blank to keep" : "At least 8 characters"}
              value={secret}
              disabled={clearSecret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </label>
          {client?.has_trigger_secret ? (
            <label className="flex items-center gap-2 text-xs text-muted">
              <input type="checkbox" checked={clearSecret} onChange={(e) => setClearSecret(e.target.checked)} />
              Remove the saved secret
            </label>
          ) : null}
        </fieldset>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[1fr_auto]">
          <label className={label}>
            Notes
            <textarea className={input} rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} />
          </label>
          <div className="flex flex-col gap-3">
            <label className={label}>
              Order
              <input type="number" min={0} max={1000} className={`${input} w-24`} value={form.sort_order} onChange={(e) => set("sort_order", Number(e.target.value))} />
            </label>
            <label className="flex items-center gap-2 text-sm text-foreground">
              <input type="checkbox" checked={form.active} onChange={(e) => set("active", e.target.checked)} />
              Active
            </label>
          </div>
        </div>

        {error ? <p className="rounded-xl bg-[#fde8e8] px-3 py-2 text-sm text-[#b42318]">{error}</p> : null}

        <div className="flex flex-wrap items-center justify-between gap-3">
          {onDelete ? (
            <button type="button" onClick={onDelete} className="text-xs font-semibold text-[#b42318] hover:underline">
              Delete client
            </button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" onClick={onCancel} className="rounded-full border border-border px-4 py-2 text-sm font-semibold text-foreground hover:bg-surface-muted">
              Cancel
            </button>
            <button type="submit" disabled={saving} className="rounded-full bg-foreground px-5 py-2 text-sm font-semibold text-background hover:opacity-90 disabled:opacity-50">
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
