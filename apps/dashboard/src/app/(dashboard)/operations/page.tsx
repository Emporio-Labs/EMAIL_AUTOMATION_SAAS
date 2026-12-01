"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/components/auth-gate";
import { Topbar } from "@/components/topbar";
import { MetricCard } from "@/components/metric-card";
import { ClientCard } from "@/components/ops/client-card";
import { ClientForm, type ClientPayload } from "@/components/ops/client-form";
import { IssuesPanel, type NewIssue } from "@/components/ops/issues-panel";
import { apiFetch } from "@/lib/api";
import { formatIst, type OpsClient, type OpsIssue, type OpsOverview } from "@/lib/ops";

const REFRESH_MS = 60_000;

// YUGAAS operations dashboard: every client system's weekly report email and
// health, plus an issues list. System admins only.
export default function OperationsPage() {
  const { token, isAdmin } = useAuth();
  const [overview, setOverview] = useState<OpsOverview | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [issues, setIssues] = useState<OpsIssue[]>([]);
  const [issuesLoading, setIssuesLoading] = useState(true);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; action: "health" | "send" } | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [editing, setEditing] = useState<OpsClient | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (token && !isAdmin) window.location.href = "/overview";
  }, [token, isAdmin]);

  const loadOverview = useCallback(async () => {
    if (!token) return;
    try {
      setOverview(await apiFetch<OpsOverview>("/v1/admin/ops/overview", token));
      setOverviewError(null);
    } catch (err) {
      setOverviewError((err as Error).message ?? "Failed to load clients");
    }
  }, [token]);

  const loadIssues = useCallback(async () => {
    if (!token) return;
    try {
      const res = await apiFetch<{ issues: OpsIssue[] }>("/v1/admin/ops/issues", token);
      setIssues(res.issues ?? []);
      setIssuesError(null);
    } catch (err) {
      setIssuesError((err as Error).message ?? "Failed to load issues");
    } finally {
      setIssuesLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!token || !isAdmin) return;
    // Both loaders set state only after their fetch resolves, not synchronously.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadOverview();
    void loadIssues();
    const timer = setInterval(() => void loadOverview(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [token, isAdmin, loadOverview, loadIssues]);

  async function checkHealth(client: OpsClient) {
    setBusy({ id: client.id, action: "health" });
    setNotice(null);
    try {
      const res = await apiFetch<{ check: { ok: boolean; status_code: number | null; response_ms: number | null; error: string | null } }>(
        `/v1/admin/ops/clients/${client.id}/check-health`,
        token,
        { method: "POST" },
      );
      setNotice({
        ok: res.check.ok,
        text: res.check.ok
          ? `${client.name} is up (${res.check.status_code}, ${res.check.response_ms} ms).`
          : `${client.name} is down: ${res.check.error ?? "no response"}.`,
      });
      await loadOverview();
    } catch (err) {
      setNotice({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  async function sendNow(client: OpsClient) {
    if (!window.confirm(`Ask ${client.name} to send its report now? It goes to the usual recipients.`)) return;
    setBusy({ id: client.id, action: "send" });
    setNotice(null);
    try {
      const res = await apiFetch<{ result: { message: string } }>(`/v1/admin/ops/clients/${client.id}/send-report`, token, { method: "POST" });
      setNotice({ ok: true, text: `${client.name}: ${res.result.message}. The email appears here once it is sent.` });
      setTimeout(() => void loadOverview(), 5000);
    } catch (err) {
      setNotice({ ok: false, text: `${client.name}: ${(err as Error).message}` });
    } finally {
      setBusy(null);
    }
  }

  async function saveClient(payload: ClientPayload) {
    setSaving(true);
    setFormError(null);
    try {
      if (editing === "new") {
        await apiFetch("/v1/admin/ops/clients", token, { method: "POST", body: JSON.stringify(payload) });
      } else if (editing) {
        await apiFetch(`/v1/admin/ops/clients/${editing.id}`, token, { method: "PATCH", body: JSON.stringify(payload) });
      }
      setEditing(null);
      await loadOverview();
    } catch (err) {
      setFormError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  async function deleteClient(client: OpsClient) {
    if (!window.confirm(`Delete ${client.name}? Its health history goes too; its issues stay as General.`)) return;
    try {
      await apiFetch(`/v1/admin/ops/clients/${client.id}`, token, { method: "DELETE" });
      setEditing(null);
      await Promise.all([loadOverview(), loadIssues()]);
    } catch (err) {
      setFormError((err as Error).message);
    }
  }

  async function createIssue(draft: NewIssue): Promise<boolean> {
    try {
      await apiFetch("/v1/admin/ops/issues", token, { method: "POST", body: JSON.stringify(draft) });
      await Promise.all([loadIssues(), loadOverview()]);
      return true;
    } catch (err) {
      setIssuesError((err as Error).message);
      return false;
    }
  }

  async function updateIssue(id: string, patch: Partial<OpsIssue>) {
    setIssues((list) => list.map((i) => (i.id === id ? { ...i, ...patch } : i)));
    try {
      await apiFetch(`/v1/admin/ops/issues/${id}`, token, { method: "PATCH", body: JSON.stringify(patch) });
    } catch (err) {
      setIssuesError((err as Error).message);
    }
    await Promise.all([loadIssues(), loadOverview()]);
  }

  async function deleteIssue(issue: OpsIssue) {
    if (!window.confirm(`Delete "${issue.title}"?`)) return;
    try {
      await apiFetch(`/v1/admin/ops/issues/${issue.id}`, token, { method: "DELETE" });
    } catch (err) {
      setIssuesError((err as Error).message);
    }
    await Promise.all([loadIssues(), loadOverview()]);
  }

  if (!isAdmin) {
    return <div className="flex min-h-screen items-center justify-center text-sm text-muted">Verifying administrator access…</div>;
  }

  const clients = overview?.clients ?? [];
  const active = clients.filter((c) => c.active);
  const needsAttention = active.filter((c) => c.alerts.some((a) => a.level === "alert"));
  const reporting = active.filter((c) => c.reports_enabled);
  const reportsOk = reporting.filter((c) => ["opened", "delivered", "sent", "queued"].includes(c.report.state));
  const monitored = active.filter((c) => c.health_url);
  const up = monitored.filter((c) => c.health.state === "up");

  return (
    <div className="flex min-h-screen flex-col">
      <Topbar title="Operations" subtitle="YUGAAS clients: weekly report emails, system health and open issues." />

      <main className="fade-in mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6 px-6 py-8">
        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <MetricCard label="Need attention" value={overview ? needsAttention.length : "—"} trend={overview ? `of ${active.length} clients` : undefined} />
          <MetricCard label="Reports this week" value={overview ? `${reportsOk.length}/${reporting.length}` : "—"} trend="sent on time" />
          <MetricCard label="Systems up" value={overview ? `${up.length}/${monitored.length}` : "—"} trend="checked every 5 min" />
          <MetricCard
            label="Open issues"
            value={overview ? overview.open_issues : "—"}
            trend={overview?.urgent_issues ? `${overview.urgent_issues} high or urgent` : undefined}
          />
        </div>

        {overviewError ? <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">{overviewError}</div> : null}
        {notice ? (
          <div
            className={`flex items-start justify-between gap-3 rounded-2xl px-4 py-3 text-sm ${
              notice.ok ? "bg-accent-soft text-accent-dark" : "bg-[#fde8e8] text-[#b42318]"
            }`}
            role="status"
          >
            <span>{notice.text}</span>
            <button onClick={() => setNotice(null)} className="text-xs font-semibold" aria-label="Dismiss">
              ✕
            </button>
          </div>
        ) : null}

        <div className="flex items-center justify-between">
          <h2 className="font-display text-2xl text-foreground">Clients</h2>
          <div className="flex items-center gap-3">
            {overview ? <span className="text-xs text-muted">Updated {formatIst(overview.now)}</span> : null}
            <button
              onClick={() => {
                setFormError(null);
                setEditing("new");
              }}
              className="rounded-full border border-border px-4 py-2 text-xs font-semibold text-foreground hover:bg-surface-muted"
            >
              + Add client
            </button>
          </div>
        </div>

        {!overview && !overviewError ? (
          <p className="text-sm text-muted">Loading clients…</p>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {clients.map((client) => (
              <ClientCard
                key={client.id}
                client={client}
                busy={busy?.id === client.id ? busy.action : null}
                onCheckHealth={() => void checkHealth(client)}
                onSendNow={() => void sendNow(client)}
                onEdit={() => {
                  setFormError(null);
                  setEditing(client);
                }}
              />
            ))}
          </div>
        )}

        <IssuesPanel
          issues={issues}
          clients={clients.map((c) => ({ id: c.id, name: c.name }))}
          loading={issuesLoading}
          error={issuesError}
          onCreate={createIssue}
          onUpdate={(id, patch) => void updateIssue(id, patch)}
          onDelete={(issue) => void deleteIssue(issue)}
        />
      </main>

      {editing ? (
        <ClientForm
          key={editing === "new" ? "new" : editing.id}
          client={editing === "new" ? null : editing}
          saving={saving}
          error={formError}
          onSave={(payload) => void saveClient(payload)}
          onDelete={editing === "new" ? undefined : () => void deleteClient(editing)}
          onCancel={() => setEditing(null)}
        />
      ) : null}
    </div>
  );
}
