import {
  isPersonalCodexLimitFailure,
  isPersonalCodexModelNotInPlanFailure,
  PERSONAL_CODEX_LIMIT_MESSAGE,
  PERSONAL_CODEX_MODEL_NOT_IN_PLAN_MESSAGE,
  PERSONAL_CODEX_SUBSCRIPTION_EXPIRED_MESSAGE,
  isPersonalCodexUnavailableFailure,
  PERSONAL_CODEX_UNAVAILABLE_MESSAGE,
  isPersonalClaudeUnavailableFailure,
  PERSONAL_CLAUDE_UNAVAILABLE_MESSAGE
} from "./composer-notices";

interface ReplyFailure {
  readonly code?: unknown;
  readonly details?: {
    readonly apiErrorMessage?: unknown;
    readonly message?: unknown;
    readonly upstreamMessage?: unknown;
  } | undefined;
  readonly message?: unknown;
}

/** A model router failure code, such as `model_not_in_plan`, rather than prose. */
function isRouterCode(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]+(?:_[a-z]+)*$/i.test(value);
}

/** The member's own Claude subscription ran out of usage. */
export const CLAUDE_LIMIT_MESSAGE = "You've hit your Claude usage limit. Try again after it resets, or switch models to keep going.";

/** A failure's router code and message, both lowercased. */
function failureParts(cause: unknown): { code: string; message: string; failure: ReplyFailure | null } {
  const failure = typeof cause === "object" && cause !== null ? cause as ReplyFailure : null;
  // Eve reports every model call failure as MODEL_CALL_FAILED and carries the
  // router's own code in details.apiErrorMessage. For a refusal it will not
  // retry (a 4xx), that code is also the whole of the message, and the
  // router's sentence moves to details.message, so all three are read.
  const routerCode = isRouterCode(cause) ? cause : isRouterCode(failure?.details?.apiErrorMessage)
    ? failure.details.apiErrorMessage
    : isRouterCode(failure?.message) && (failure.message.includes("_") || ["auth", "inference", "timeout"].includes(failure.message.toLowerCase()))
      ? failure.message : undefined;
  const code = (
    routerCode
      ?? (cause instanceof Error
        ? cause.name
        : typeof failure?.code === "string"
          ? failure.code
          : "")
  ).toLowerCase();
  const message = [
    cause instanceof Error
      ? cause.message
      : typeof failure?.message === "string"
        ? failure.message
        : String(cause),
    typeof failure?.details?.message === "string" ? failure.details.message : ""
  ].join(" ").toLowerCase();
  return { code, message, failure };
}

function isQuotaFailure(code: string, message: string): boolean {
  return code === "quota_exhausted"
    || message.includes("quota exhausted")
    || message.includes("insufficient quota")
    || code === "payment_required"
    || code === "credit_exhausted"
    || code === "insufficient_credits"
    || message.includes("credit balance")
    || message.includes("credit limit")
    || message.includes("credits exhausted")
    || message.includes("insufficient credit")
    || message.includes("spend limit")
    || message.includes("payment required");
}

function isRateLimitFailure(code: string, message: string): boolean {
  return code === "rate_limited" || message.includes("rate limited");
}

/** The router's code for a Claude subscription limit is `rate_limit`; every other lane says `rate_limited`. */
function isClaudeLimitFailure(code: string, message: string): boolean {
  return code === "rate_limit" || (message.includes("claude subscription") && message.includes("usage limit"));
}

/** Turns model-routing failures into accurate copy meant for a person, not an operator. */
export function replyFailureMessage(cause: unknown): string | null {
  const { code, message, failure } = failureParts(cause);

  if (code === "subscription_expired") return PERSONAL_CODEX_SUBSCRIPTION_EXPIRED_MESSAGE;
  const upstreamMessage = failure?.details?.upstreamMessage;
  if (typeof upstreamMessage === "string") {
    return safeProviderFailureMessage(upstreamMessage)
      ? `Your model provider couldn't complete this response: ${upstreamMessage}`
      : "Your model provider couldn't complete this response.";
  }

  if (isClaudeLimitFailure(code, message)) return CLAUDE_LIMIT_MESSAGE;
  // Checked before the generic quota and rate-limit copy: the member's own
  // Codex plan running out is fixed by picking another model, not by waiting.
  if (isPersonalCodexModelNotInPlanFailure(code, message)) return PERSONAL_CODEX_MODEL_NOT_IN_PLAN_MESSAGE;
  if (isPersonalCodexLimitFailure(code, message)) return PERSONAL_CODEX_LIMIT_MESSAGE;
  if (code === "auth" || message.includes("authentication failed")) {
    return "Puffle couldn't finish that reply because the model connection needs to be reconnected.";
  }
  if (isPersonalCodexUnavailableFailure(code, message)) return PERSONAL_CODEX_UNAVAILABLE_MESSAGE;
  if (isPersonalClaudeUnavailableFailure(code, message)) return PERSONAL_CLAUDE_UNAVAILABLE_MESSAGE;
  if (isQuotaFailure(code, message)) {
    return "Puffle couldn't finish that reply because the model provider has no available credits or quota. Please try again later.";
  }
  if (isRateLimitFailure(code, message)) {
    return "Puffle couldn't finish that reply because the model provider is rate limited. Try again shortly.";
  }
  if (code === "timeout" || message.includes("inference timed out")) {
    return "Puffle couldn't finish that reply because the model timed out. Try again.";
  }
  if (code === "billing_policy_unavailable" || message.includes("puffle is temporarily unavailable") || message.includes("emaxconnsession")) {
    return "Puffle couldn't finish that reply because the service is temporarily unavailable. Try again shortly.";
  }
  if (
    code === "model_unavailable"
    || message.includes("inference is unavailable")
    || message.includes("service temporarily unavailable")
    || message.includes("no available provider")
  ) {
    return "Puffle couldn't finish that reply because the model provider is temporarily unavailable. Try again.";
  }
  if (code === "model_call_failed" || code === "inference" || message.includes("inference failed")) {
    return "Puffle couldn't finish that reply because the model request failed.";
  }
  return null;
}

function safeProviderFailureMessage(value: string): boolean {
  return value.length > 0
    && !/^data:|^blob:/i.test(value)
    && !/\bBearer\s+\S+/i.test(value)
    && !/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/.test(value)
    && !/https?:\/\/\S+/i.test(value);
}
