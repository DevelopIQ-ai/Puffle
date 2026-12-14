const DAY_MS = 24 * 60 * 60 * 1000;

function startOfDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function timeLabel(date: Date): string {
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Formats a durable message timestamp relative to the supplied current time. */
export function formatMessageTimestamp(iso: string, now: Date): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;

  const daysAgo = Math.floor((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (daysAgo === 0) return timeLabel(date);
  if (daysAgo === 1) return `Yesterday ${timeLabel(date)}`;
  if (daysAgo > 1 && daysAgo < 7) {
    return `${date.toLocaleDateString(undefined, { weekday: "long" })} ${timeLabel(date)}`;
  }
  return `${date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })} ${timeLabel(date)}`;
}

/** Formats the absolute date and time used by a message timestamp tooltip. */
export function formatAbsoluteMessageTimestamp(iso: string): string | undefined {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleString(undefined, { dateStyle: "full", timeStyle: "long" });
}
