import { executorOAuthCallbackUrl } from "./executor-oauth-public.ts";

/** Rebuild under the origin saved at start, preserving RFC 9207's issuer for
 * the SDK's authorization-response validation. Never infer it from a provider
 * URL or substitute the expected issuer for the value the provider returned. */
export function v2OAuthCallbackUrl(
  input: { state: string | null; code: string | null; issuer?: string | null },
  origin?: string
): string | null {
  const base = executorOAuthCallbackUrl(origin);
  if (base === null || input.state === null || input.code === null) return null;
  const url = new URL(base);
  url.searchParams.set("state", input.state);
  url.searchParams.set("code", input.code);
  if (input.issuer !== undefined && input.issuer !== null) url.searchParams.set("iss", input.issuer);
  return url.toString();
}
