/** Options accepted by Clerk's browser session-token provider. */
export type SessionTokenOptions = { skipCache?: boolean; organizationId?: string };
export type SessionToken = (options?: SessionTokenOptions) => Promise<string | null>;

const SESSION_TOKEN_RETRIES = 3;
const SESSION_TOKEN_RETRY_MS = 250;
const MIN_TOKEN_LIFETIME_MS = 10_000;

export class SessionExpiredError extends Error {
  constructor() {
    super("Your sign-in session expired. Reload the page or sign in again.");
    this.name = "SessionExpiredError";
  }
}

export class SessionTokenLookupError extends Error {
  constructor(cause?: unknown) {
    super("Could not refresh your sign-in session. Try again.", { cause });
    this.name = "SessionTokenLookupError";
  }
}

/** An expiry hint only; callers must still send the token for server verification. */
export function sessionTokenNeedsRefresh(token: string, minimumLifetimeMs = MIN_TOKEN_LIFETIME_MS): boolean {
  try {
    const payload = token.split(".")[1];
    if (payload === undefined) return false;
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: unknown };
    // This unverified claim is only a refresh hint. The server still verifies
    // the signature and organization before granting any access.
    return typeof claims.exp === "number" && Number.isFinite(claims.exp)
      && claims.exp * 1_000 <= Date.now() + minimumLifetimeMs;
  } catch {
    // Preserve server-side validation for opaque or malformed credentials.
    return false;
  }
}

/** Refresh stale cached tokens, including tokens returned after a tab resumes. */
export async function resolveSessionToken(token: SessionToken, forceRefresh = false, signal?: AbortSignal): Promise<string> {
  let lookupFailed = false;
  let lookupCause: unknown;
  for (let attempt = 0; attempt < SESSION_TOKEN_RETRIES; attempt += 1) {
    signal?.throwIfAborted();
    try {
      const value = await abortableLookup(token({ skipCache: forceRefresh || attempt > 0 }), signal);
      // A forced refresh is authoritative for freshness. Checking its expiry
      // against browser time again would reject valid tokens under clock skew.
      if (typeof value === "string" && value.length > 0 && (forceRefresh || attempt > 0 || !sessionTokenNeedsRefresh(value))) return value;
    } catch (cause) {
      signal?.throwIfAborted();
      lookupFailed = true;
      lookupCause = cause;
      // A short network failure or Clerk refresh race gets the same bounded retry.
    }
    if (attempt < SESSION_TOKEN_RETRIES - 1) {
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, SESSION_TOKEN_RETRY_MS * (attempt + 1));
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
  if (lookupFailed) throw new SessionTokenLookupError(lookupCause);
  throw new SessionExpiredError();
}

/** Clerk does not accept a signal. Detach from its pending lookup on navigation. */
function abortableLookup(lookup: Promise<string | null>, signal?: AbortSignal): Promise<string | null> {
  if (signal === undefined) return lookup;
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason); };
    const cleanup = () => signal.removeEventListener("abort", abort);
    signal.addEventListener("abort", abort, { once: true });
    lookup.then(value => { cleanup(); resolve(value); }, cause => { cleanup(); reject(cause); });
    if (signal.aborted) abort();
  });
}
