export function normalizeSlackTarget(value: string): string {
  const target = value.trim().replace(/^#/, "");
  if (/^[CDGU][A-Z0-9]{5,}$/.test(target)) return target;
  if (/^[a-z0-9][a-z0-9_-]{0,79}$/.test(target)) return target;
  throw new Error("Use a Slack channel name such as #daily-standup or a Slack channel ID.");
}
