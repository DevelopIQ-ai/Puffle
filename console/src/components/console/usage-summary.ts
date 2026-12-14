export interface UsageLimit {
  label: string;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface UsageSummary {
  percent: number;
  /** Set only while a limit is used up: which one, and when it comes back. */
  reached: string | null;
  /** The percent's own line for its tooltip: which limit it is, when it resets, and any tighter one. */
  detail: string;
}

/** One account's usage as a single percent: the longest limit leads, and a used-up limit is named. */
export function usageSummary(limits: readonly UsageLimit[]): UsageSummary | null {
  if (limits.length === 0) return null;
  const sorted = [...limits].sort((a, b) => windowHours(a.label) - windowHours(b.label));
  const empty = sorted.find((limit) => remaining(limit) === 0);
  const reached = empty === undefined
    ? null
    : `${limitName(empty.label)} limit reached${empty.resetsAt === null ? "" : ` · resets ${formatUsageReset(empty.resetsAt)}`}`;
  const main = sorted[sorted.length - 1];
  const percent = remaining(main);
  const parts = [`${limitName(main.label)} limit`];
  if (main.resetsAt !== null) parts.push(`resets ${formatUsageReset(main.resetsAt)}`);
  for (const limit of sorted.slice(0, -1)) {
    if (remaining(limit) < percent) parts.push(`${limitName(limit.label)} ${remaining(limit)}% left`);
  }
  return { percent, reached, detail: parts.join(" · ") };
}

/** "5 hour" reads "5-hour", "30 day" reads "30-day"; other labels stay as they are. */
export function limitName(label: string): string {
  const span = /^(\d+) (hour|day)$/.exec(label);
  return span === null ? label : `${span[1]}-${span[2]}`;
}

export function remaining(limit: UsageLimit): number {
  return Math.max(0, Math.min(100, Math.round(limit.remainingPercent)));
}

/** The time when the reset is within a day, otherwise the date. */
export function formatUsageReset(value: string, now = new Date()): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "later";
  const soon = date.getTime() - now.getTime() < 24 * 60 * 60 * 1000;
  return new Intl.DateTimeFormat(undefined, soon ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric" }).format(date);
}

function windowHours(label: string): number {
  if (label === "Weekly") return 168;
  const span = /^(\d+) (hour|day)$/.exec(label);
  if (span === null) return 0;
  return Number(span[1]) * (span[2] === "day" ? 24 : 1);
}
