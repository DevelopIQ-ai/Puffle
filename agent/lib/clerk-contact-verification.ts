import { accountUser } from "./account-directory.ts";
import { userHasVerifiedContact, type ContactVerificationUser } from "./contact-verification.ts";

export type ContactUserLookup = (userId: string) => Promise<ContactVerificationUser>;

export type ContactVerificationDiagnostic = {
  readonly source: "claim" | "lookup" | "reused";
  readonly outcome: "verified" | "unverified" | "lookup_failed";
  readonly status: number | null;
};

function lookupFailureStatus(cause: unknown): number | null {
  try {
    const status = typeof cause === "object" && cause !== null && "status" in cause
      ? (cause as { status: unknown }).status : null;
    return typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  } catch {
    return null;
  }
}

const lookupContactUser: ContactUserLookup = userId => accountUser(userId);

/** How long one process trusts a verified answer from Clerk's user API before asking again. */
const VERIFIED_CONTACT_REUSE_MS = 5 * 60_000;
const VERIFIED_CONTACT_LIMIT = 10_000;

export interface VerifiedContactMemo {
  /** True while a verified answer for this person is still inside its reuse window. */
  recall(userId: string): boolean;
  /** Asks the lookup, sharing one request among checks that arrive together. */
  check(userId: string): Promise<boolean>;
  /** Forgets every remembered answer. */
  clear(): void;
}

/**
 * Remembers verified contacts so a session without the signed claim costs one
 * Clerk request per person per window instead of one per API call. Only a
 * verified answer is kept: an unverified or failed answer is asked again on the
 * next call, so a person who verifies is admitted at once.
 */
export function verifiedContactMemo(
  lookup: ContactUserLookup,
  { reuseMs = VERIFIED_CONTACT_REUSE_MS, limit = VERIFIED_CONTACT_LIMIT, now = Date.now }: { reuseMs?: number; limit?: number; now?: () => number } = {}
): VerifiedContactMemo {
  const verifiedUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<boolean>>();
  const remember = (userId: string): void => {
    verifiedUntil.delete(userId);
    verifiedUntil.set(userId, now() + reuseMs);
    if (verifiedUntil.size > limit) verifiedUntil.delete(verifiedUntil.keys().next().value!);
  };
  return {
    recall(userId) {
      const until = verifiedUntil.get(userId);
      if (until === undefined) return false;
      if (until > now()) return true;
      verifiedUntil.delete(userId);
      return false;
    },
    check(userId) {
      const pending = inFlight.get(userId);
      if (pending !== undefined) return pending;
      const request = lookup(userId)
        .then((user) => {
          const verified = userHasVerifiedContact(user);
          if (verified) remember(userId);
          return verified;
        })
        .finally(() => inFlight.delete(userId));
      inFlight.set(userId, request);
      return request;
    },
    clear() {
      verifiedUntil.clear();
      inFlight.clear();
    }
  };
}

const clerkVerifiedContacts = verifiedContactMemo(lookupContactUser);

/** Forgets the verified contacts this process holds, for tests that change what Clerk answers between cases. */
export function resetVerifiedContactsForTests(): void {
  clerkVerifiedContacts.clear();
}

/** Refuse access while proof is unavailable without treating the person as signed out. */
export class ContactVerificationUnavailableError extends Error {
  readonly response: Response;

  constructor() {
    super("Your sign-in could not be checked just now. Try again.");
    this.name = "ContactVerificationUnavailableError";
    // Eve's auth walker also returns response-bearing errors before trying
    // another identity. Console auth boundaries return this same refusal.
    this.response = Response.json({
      ok: false,
      error: this.message,
      code: "contact_verification_unavailable",
      retryable: true
    }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}

/**
 * Only pass claims from a verified Clerk session, never request headers or metadata.
 * An unavailable authoritative lookup throws a retryable, closed refusal.
 * Without `lookup`, Clerk's user API is asked through the process-wide memo.
 */
export async function clerkHasVerifiedContact(
  userId: string,
  claims: Record<string, unknown> | null | undefined,
  lookup?: ContactUserLookup,
  diagnostic?: (result: ContactVerificationDiagnostic) => void
): Promise<boolean> {
  const report = (result: ContactVerificationDiagnostic): void => {
    try { diagnostic?.(result); } catch { /* Diagnostics must not change authorization. */ }
  };
  if (typeof claims?.puffle_contact_verified === "boolean") {
    const verified = claims.puffle_contact_verified;
    report({ source: "claim", outcome: verified ? "verified" : "unverified", status: null });
    return verified;
  }
  if (lookup === undefined && clerkVerifiedContacts.recall(userId)) {
    report({ source: "reused", outcome: "verified", status: null });
    return true;
  }
  // Tokens issued before the custom claim was configured still need an authoritative check.
  try {
    const verified = lookup === undefined
      ? await clerkVerifiedContacts.check(userId)
      : userHasVerifiedContact(await lookup(userId));
    report({ source: "lookup", outcome: verified ? "verified" : "unverified", status: 200 });
    return verified;
  } catch (cause) {
    const status = lookupFailureStatus(cause);
    report({ source: "lookup", outcome: "lookup_failed", status });
    if (status === 404) return false;
    throw new ContactVerificationUnavailableError();
  }
}
