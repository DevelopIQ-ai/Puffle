/**
 * The member's own IANA zone, as their operating system reports it. It follows
 * the device setting rather than the network, so a VPN does not move it. The
 * runtime uses it only to pick the calendar day, never as identity.
 */
export const BROWSER_TIMEZONE_HEADER = "x-puffle-timezone";

export function browserTimeZoneHeaders(): Record<string, string> {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone.length > 0 ? { [BROWSER_TIMEZONE_HEADER]: zone } : {};
  } catch {
    return {};
  }
}
