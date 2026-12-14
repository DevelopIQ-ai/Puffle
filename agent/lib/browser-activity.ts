/** Display metadata only. Never infer an activity from executable code or page output. */
export const BROWSER_ACTIVITY_LIMIT = 80;
export const BROWSER_ACTIVITY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} .,'’()!?-]*$/u;

export function browserActivityText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.replace(/\s+/gu, " ").trim();
  return label.length <= BROWSER_ACTIVITY_LIMIT && BROWSER_ACTIVITY_PATTERN.test(label) ? label : undefined;
}
