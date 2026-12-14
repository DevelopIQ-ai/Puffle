import { AUTHORIZATION_RESULT_PREFIX, AUTHORIZATION_TTL_MS } from "./connection-authorization";

/**
 * A plugin sign-in that left this tab for the provider and will come back to
 * it. Kept in sessionStorage, which belongs to this one tab and survives the
 * round trip; it holds no credentials, only which app and which attempt.
 */
export const SAME_TAB_CONNECT_KEY = "puffle:same-tab-connect";

export interface SameTabConnect {
  /** The app's slug, e.g. "linear". */
  integration: string;
  /** The app's name for the result message. */
  name: string;
  scope: "personal" | "workspace";
  /** The attempt's verified state; the callback files its result under it. */
  state: string;
  /** Where the callback sends the tab back to. */
  returnPath: string;
  startedAt: number;
  /** Reauthorization updates this saved profile rather than adding an account. */
  reconnectName?: string;
  /** The accounts this person already had for the app, to spot signing in with one of them again. */
  known?: { names: string[]; labels: string[] };
}

/** "checking" while the fresh accounts load, so the window can open at once. */
export type SameTabConnectResult = SameTabConnect & { outcome: "checking" | "connected" | "failed" | "duplicate" };

/**
 * Whether a finished sign-in only reached an account the person already had:
 * nothing new appeared, or what appeared carries an existing account's name.
 */
export function isDuplicateAccount(
  attempt: SameTabConnect,
  accounts: ReadonlyArray<{ name: string; label: string | null }>
): boolean {
  // A reconnect deliberately keeps its profile name, so no newly added name
  // is evidence of success rather than an accidental duplicate account.
  if (attempt.reconnectName) return false;
  // A first account can only be new; only a second sign-in can repeat one.
  if (!attempt.known || attempt.known.names.length === 0) return false;
  const known = new Set(attempt.known.names);
  const added = accounts.filter((account) => !known.has(account.name));
  if (added.length === 0) return true;
  const labels = new Set(attempt.known.labels.map((label) => label.toLowerCase()));
  // With no provider names on either side the accounts cannot be told apart, so
  // another unnamed account is taken to be the same one signed in again.
  const unnamed = (account: { label: string | null }) => !account.label?.trim();
  if (attempt.known.labels.length === 0 && added.every(unnamed)) return true;
  return added.every((account) => !unnamed(account) && labels.has(account.label!.trim().toLowerCase()));
}

/** Drops the attempt this tab was about to leave for, when the person cancels it. */
export function forgetSameTabConnect(): void {
  try {
    window.sessionStorage.removeItem(SAME_TAB_CONNECT_KEY);
  } catch { /* Nothing was stored. */ }
}

export function rememberSameTabConnect(attempt: SameTabConnect): void {
  try {
    window.sessionStorage.setItem(SAME_TAB_CONNECT_KEY, JSON.stringify(attempt));
  } catch { /* Without storage the sign-in still works; only the return message is lost. */ }
}

/**
 * Reads and forgets the attempt this tab left for. Coming back without a
 * connected result, whether by the back button or a refused sign-in, is a
 * failure the page can offer to retry.
 */
export function takeSameTabConnect(): SameTabConnectResult | null {
  try {
    const raw = window.sessionStorage.getItem(SAME_TAB_CONNECT_KEY);
    if (raw === null) return null;
    window.sessionStorage.removeItem(SAME_TAB_CONNECT_KEY);
    const attempt = JSON.parse(raw) as SameTabConnect;
    if (typeof attempt?.integration !== "string" || typeof attempt.state !== "string") return null;
    if (Date.now() - attempt.startedAt > AUTHORIZATION_TTL_MS) return null;
    const result = JSON.parse(window.localStorage.getItem(AUTHORIZATION_RESULT_PREFIX + attempt.state) ?? "null") as { outcome?: string } | null;
    return { ...attempt, outcome: result?.outcome === "connected" ? "connected" : "failed" };
  } catch {
    return null;
  }
}

/**
 * The callback page's return trip: when this tab left Puffle for a sign-in,
 * go straight back to where it started, success or not.
 */
export function sameTabReturnScript(): string {
  return `<script>
try {
  const attempt = JSON.parse(sessionStorage.getItem(${JSON.stringify(SAME_TAB_CONNECT_KEY)}) || "null");
  const back = attempt && attempt.returnPath;
  if (typeof back === "string" && back.startsWith("/") && !back.startsWith("//")) {
    // Leave before anything is drawn, so this page never flashes on the way back.
    document.documentElement.style.visibility = "hidden";
    location.replace(back);
  }
} catch {}
</script>`;
}
