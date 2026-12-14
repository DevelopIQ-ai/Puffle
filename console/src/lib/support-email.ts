/**
 * Where the console sends people who need help. Defaults to Puffle's support
 * address; a self-hosted deployment points `NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL`
 * at its own contact. The transcript e2e harness bundles this module without
 * a `process` global, so the lookup is guarded.
 */
export const supportEmail =
  (typeof process === "undefined" ? undefined : process.env.NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL)?.trim() || "support@puffle.ai";

export const SUPPORT_EMAIL_PATH = "/support-email.json";

const ADDRESS = /^[^\s@<>"?&#/%\\:]+@[^\s@<>"?&#/%\\:]+$/;

export function configuredSupportEmail(value: unknown): string | null {
  const address = typeof value === "string" ? value.trim() : "";
  return ADDRESS.test(address) ? address : null;
}
