/** No account or browser data is part of the durable continuation identity. */
export async function browserLoginContinuationId(sessionId: string, revision: number): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`puffle:browser-sign-in:${sessionId}:${revision}`));
  const bytes = new Uint8Array(digest).slice(0, 16);
  // The Eve console channel accepts UUIDv4 delivery ids.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface BrowserLoginContinuation {
  revision: number | null;
  signal: AbortSignal;
}

export function reportBrowserLoginContinuationFailure(stage: "storage_read" | "storage_write" | "lock" | "dispatch" | "stream", cause: unknown): void {
  const names = ["Error", "TypeError", "AbortError", "SecurityError", "QuotaExceededError", "ApiError", "ClientError"];
  const name = cause instanceof Error || cause instanceof DOMException ? cause.name : "Error";
  // Exception messages can contain website or account values. Emit only the
  // fixed stage and a known exception class.
  console.warn("Browser sign-in continuation failed", { stage, error: names.includes(name) ? name : "Error" });
}

/** Reconcile only the same durable continuation receipt, never replay a browser action. */
export function browserLoginContinuationCanRetry(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  if (cause instanceof TypeError || cause.name === "TimeoutError") return true;
  const status = "status" in cause ? cause.status : undefined;
  return typeof status === "number" && (status === 408 || status === 429 || (status >= 500 && status < 600));
}
