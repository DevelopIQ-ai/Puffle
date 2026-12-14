/**
 * Time zone helpers for the per-turn identity block. A date is only meaningful
 * next to the zone it was computed in, so both travel together.
 */

/**
 * A valid IANA time zone. Region names keep the source's name, because ICU
 * resolves some current names to legacy aliases (Asia/Kolkata to
 * Asia/Calcutta); casing is canonicalized whenever ICU knows the same name.
 */
export function validTimeZone(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || /[\u0000-\u001f\u007f]/u.test(trimmed)) return undefined;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: trimmed }).resolvedOptions().timeZone;
    return !trimmed.includes("/") || resolved.toLowerCase() === trimmed.toLowerCase() ? resolved : trimmed;
  } catch {
    return undefined;
  }
}

/** The calendar day in `timeZone`, formatted YYYY-MM-DD. */
export function calendarDate(at: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(at);
  const part = (type: "year" | "month" | "day") => parts.find((candidate) => candidate.type === type)?.value;
  const year = part("year");
  const month = part("month");
  const day = part("day");
  return year !== undefined && month !== undefined && day !== undefined
    ? `${year}-${month}-${day}`
    : at.toISOString().slice(0, 10);
}

/**
 * The console member's zone, as their browser reports it from the device
 * setting. It is a client claim, which is fine: a zone grants nothing, and it
 * only shapes which calendar day the model sees.
 */
export function browserTimeZone(request: Request): string | undefined {
  return validTimeZone(request.headers.get("x-puffle-timezone"));
}
