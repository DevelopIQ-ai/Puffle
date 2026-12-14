const COMPLETION_REASONS = new Set([
  "invalid_callback", "already_completed", "expired", "denied", "invalid_client",
  "exchange_failed", "account_unavailable"
]);

/** SDK completion reasons are authored enums. Provider messages, URLs, codes,
 * state and credentials are deliberately excluded from operational diagnostics. */
export function v2OAuthCompletionFailureDiagnostic(cause: unknown): { reason: string } {
  if (cause !== null && typeof cause === "object") {
    const failure = cause as { _tag?: unknown; reason?: unknown };
    if (failure._tag === "OAuthCompletionFailed" && typeof failure.reason === "string"
      && COMPLETION_REASONS.has(failure.reason)) return { reason: failure.reason };
  }
  return { reason: "unknown" };
}
