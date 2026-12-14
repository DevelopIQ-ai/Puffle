/**
 * How long ago a moment was, in the two or three characters a sidebar row has
 * room for at its right edge: "now", "4m", "6h", "3d", "2w", "5mo", "1y".
 * Anything that fails to parse, or lies in the future, reads as "now".
 */
export function shortRelativeTime(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (iso === null || iso === undefined) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/** When a chat last moved: its latest message, or its last update when it has none yet. */
export function chatLastActivity(chat: { lastMessageAt: string | null; updatedAt: string }): string {
  return chat.lastMessageAt ?? chat.updatedAt;
}

/**
 * How long ago a moment was, spelled out for a chat's status line:
 * "just now", "5 minutes ago", "13 days ago", "1 year ago".
 */
export function longRelativeTime(iso: string | null | undefined, now: number = Date.now()): string | null {
  if (iso === null || iso === undefined) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "just now";
  const units: [number, string][] = [[31536000, "year"], [2592000, "month"], [604800, "week"], [86400, "day"], [3600, "hour"], [60, "minute"]];
  for (const [size, unit] of units) {
    const count = Math.floor(seconds / size);
    if (count >= 1) return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
  }
  return "just now";
}
