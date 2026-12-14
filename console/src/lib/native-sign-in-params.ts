/**
 * The iPhone app writes its PKCE verifier into this cookie in its own web view
 * before opening the system sheet. Redeeming reads the verifier only from here,
 * so a finish link opened anywhere else cannot sign that browser in.
 */
export const NATIVE_SIGN_IN_VERIFIER_COOKIE = "puffle_native_sign_in";

export const NATIVE_SIGN_IN_PROVIDERS = ["google", "apple"] as const;
export type NativeSignInProvider = (typeof NATIVE_SIGN_IN_PROVIDERS)[number];

const PKCE_VALUE = /^[A-Za-z0-9_-]{43}$/;

export function isNativeSignInProvider(value: unknown): value is NativeSignInProvider {
  return typeof value === "string" && (NATIVE_SIGN_IN_PROVIDERS as readonly string[]).includes(value);
}

/** A base64url SHA-256 PKCE challenge, or a 32-byte verifier, as the iPhone app generates them. */
export function isPkceValue(value: unknown): value is string {
  return typeof value === "string" && PKCE_VALUE.test(value);
}
