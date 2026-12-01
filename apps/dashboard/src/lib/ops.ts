// Types and formatting for the YUGAAS operations dashboard (/operations).
// Shapes mirror GET /v1/admin/ops/overview and /v1/admin/ops/issues.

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
  failure_reason?: string | null;
};

export type ReportState = "opened" | "delivered" | "sent" | "queued" | "failed" | "due" | "missed" | "not_set_up";
export type PeriodState = "opened" | "delivered" | "sent" | "queued" | "failed" | "missed" | "untracked";
export type HealthState = "up" | "down" | "stale" | "not_set_up";

export type OpsClient = {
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
  has_trigger_secret: boolean;
  notes: string | null;
  report: {
    state: ReportState;
    last_due_at: string | null;
    next_due_at: string | null;
    latest: ReportEmail | null;
    history: { due_at: string; state: PeriodState; email: ReportEmail | null }[];
  };
  health: {
    state: HealthState;
    latest: { checked_at: string; ok: boolean; status_code: number | null; response_ms: number | null; error: string | null } | null;
    uptime_24h: number | null;
    avg_response_ms: number | null;
    down_since: string | null;
    last_failure_at: string | null;
    checks_24h: number;
  };
  recent_checks: { checked_at: string; ok: boolean; response_ms: number | null }[];
  alerts: { level: "alert" | "warn"; message: string }[];
  open_issues: number;
};

export type OpsOverview = {
  now: string;
  clients: OpsClient[];
  open_issues: number;
  urgent_issues: number;
};

export type IssueStatus = "open" | "in_progress" | "done";
export type IssuePriority = "low" | "normal" | "high" | "urgent";

export type OpsIssue = {
  id: string;
  client_id: string | null;
  title: string;
  details: string | null;
  status: IssueStatus;
  priority: IssuePriority;
  due_date: string | null;
  created_at: string;
  updated_at: string;
  done_at: string | null;
};

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const istDateTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});
const istDate = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" });

export function formatIst(iso: string | null | undefined): string {
  return iso ? istDateTime.format(new Date(iso)) : "—";
}

export function formatIstDate(iso: string | null | undefined): string {
  return iso ? istDate.format(new Date(iso)) : "—";
}

export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const minutes = Math.round((now - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export const REPORT_LABEL: Record<ReportState | PeriodState, string> = {
  opened: "Opened",
  delivered: "Delivered",
  sent: "Sent",
  queued: "Queued",
  failed: "Failed",
  due: "Due now",
  missed: "Missed",
  not_set_up: "Not set up",
  untracked: "Before reports started",
};

export const HEALTH_LABEL: Record<HealthState, string> = {
  up: "Up",
  down: "Down",
  stale: "No recent check",
  not_set_up: "No health check",
};

type Tone = "good" | "info" | "warn" | "bad" | "off";

export const TONE_CLASS: Record<Tone, string> = {
  good: "bg-accent-soft text-accent-dark",
  info: "bg-[#eaf1fd] text-[#2459b3]",
  warn: "bg-[#fff7e6] text-[#a87412]",
  bad: "bg-[#fde8e8] text-[#b42318]",
  off: "bg-surface-muted text-muted",
};

export const TONE_SWATCH: Record<Tone, string> = {
  good: "bg-[#2c8b6b]",
  info: "bg-[#7fb0f0]",
  warn: "bg-[#e0a43a]",
  bad: "bg-[#d64545]",
  off: "bg-[#e6e2d8]",
};

export function reportTone(state: ReportState | PeriodState): Tone {
  switch (state) {
    case "opened":
    case "delivered":
      return "good";
    case "sent":
    case "queued":
    case "due":
      return "info";
    case "failed":
    case "missed":
      return "bad";
    default:
      return "off";
  }
}

export function healthTone(state: HealthState): Tone {
  return state === "up" ? "good" : state === "down" ? "bad" : state === "stale" ? "warn" : "off";
}

export const PRIORITY_TONE: Record<IssuePriority, Tone> = { urgent: "bad", high: "warn", normal: "info", low: "off" };
export const STATUS_LABEL: Record<IssueStatus, string> = { open: "Open", in_progress: "In progress", done: "Done" };
