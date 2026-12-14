import { createHash, timingSafeEqual } from "node:crypto";
import { isPkceValue } from "./native-sign-in-params.ts";

/**
 * Google refuses OAuth inside an embedded web view, so the iPhone app runs
 * Google and Apple sign-in in Apple's system sign-in sheet instead. That sheet
 * has its own cookies, so the session it creates is handed back to the app as a
 * short-lived sealed code bound to a PKCE challenge (RFC 7636). Only the app
 * that started the flow holds the verifier, so a code that leaks through the
 * custom URL scheme cannot be redeemed by anyone else. The verifier travels in
 * a cookie the app set in its own web view, never in a URL, so a crafted finish
 * link cannot sign some other browser into the attacker's account.
 */
export { NATIVE_SIGN_IN_PROVIDERS, NATIVE_SIGN_IN_VERIFIER_COOKIE, isNativeSignInProvider, isPkceValue } from "./native-sign-in-params.ts";
export type { NativeSignInProvider } from "./native-sign-in-params.ts";
export const NATIVE_SIGN_IN_CALLBACK = "puffle://native-sign-in";
export const NATIVE_SIGN_IN_CODE_TTL_MS = 120_000;

interface NativeSignInGrant {
  typ: "native-sign-in";
  userId: string;
  challenge: string;
  expiresAt: number;
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function nativeSignInCallback(params: { code: string } | { error: string }): string {
  const query = new URLSearchParams(params);
  return `${NATIVE_SIGN_IN_CALLBACK}?${query.toString()}`;
}

export function mintNativeSignInCode(
  seal: (plaintext: string) => string,
  userId: string,
  challenge: string,
  now = Date.now()
): string {
  if (!userId || !isPkceValue(challenge)) throw new Error("Invalid native sign-in request.");
  const grant: NativeSignInGrant = { typ: "native-sign-in", userId, challenge, expiresAt: now + NATIVE_SIGN_IN_CODE_TTL_MS };
  return seal(JSON.stringify(grant));
}

/** Returns the Clerk user the code was minted for, or null for any invalid, expired or unbound code. */
export function redeemNativeSignInCode(
  open: (sealed: string) => string,
  code: unknown,
  verifier: unknown,
  now = Date.now()
): string | null {
  if (typeof code !== "string" || code.length > 2048 || !isPkceValue(verifier)) return null;
  let grant: Partial<NativeSignInGrant>;
  try {
    const value: unknown = JSON.parse(open(code));
    if (value === null || typeof value !== "object") return null;
    grant = value as Partial<NativeSignInGrant>;
  } catch {
    return null;
  }
  if (grant.typ !== "native-sign-in" || typeof grant.userId !== "string" || !grant.userId ||
    !isPkceValue(grant.challenge) || typeof grant.expiresAt !== "number") return null;
  const remaining = grant.expiresAt - now;
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > NATIVE_SIGN_IN_CODE_TTL_MS) return null;
  const expected = Buffer.from(grant.challenge);
  const actual = Buffer.from(pkceChallenge(verifier));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  return grant.userId;
}
