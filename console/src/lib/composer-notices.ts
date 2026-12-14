export const PERSONAL_CODEX_SUBSCRIPTION_EXPIRED_MESSAGE =
  "Your connected ChatGPT subscription is no longer active. Check or renew your ChatGPT plan, or switch to a Puffle model to continue.";

export function isPersonalCodexSubscriptionExpiredMessage(message: string): boolean {
  return message === PERSONAL_CODEX_SUBSCRIPTION_EXPIRED_MESSAGE;
}

export const PERSONAL_CODEX_LIMIT_MESSAGE =
  "Your Personal Codex hit its usage limit. Change the model to keep going, or try again when your Codex limit resets.";

export function isPersonalCodexLimitMessage(message: string): boolean {
  return message === PERSONAL_CODEX_LIMIT_MESSAGE;
}

/**
 * Whether a model-routing failure is the member's own Codex account running
 * out. `code` and `message` are already lowercased by the caller.
 */
export function isPersonalCodexLimitFailure(code: string, message: string): boolean {
  if (!message.includes("codex account")) return false;
  return code === "rate_limited"
    || code === "quota_exhausted"
    || message.includes("rate limited")
    || message.includes("quota exhausted")
    || message.includes("usage limit");
}

/**
 * What the composer tells a member whose Personal Codex plan does not include
 * the model they picked. The list of Codex models is the same for everyone,
 * so only the account itself can say a model is outside its plan.
 */
export const PERSONAL_CODEX_MODEL_NOT_IN_PLAN_MESSAGE =
  "Your Codex plan doesn't include this model. Switch to another Codex model, or use an included model.";

export function isPersonalCodexModelNotInPlanMessage(message: string): boolean {
  return message === PERSONAL_CODEX_MODEL_NOT_IN_PLAN_MESSAGE;
}

/** Whether a model-routing failure is the member's Codex plan leaving the model out. Lowercased input. */
export function isPersonalCodexModelNotInPlanFailure(code: string, message: string): boolean {
  return code === "model_not_in_plan" || (message.includes("codex account") && message.includes("plan does not include"));
}

export const PERSONAL_CODEX_UNAVAILABLE_MESSAGE =
  "Puffle couldn't finish this reply because the selected Codex account is unavailable or was disconnected. Reconnect it or pick another Codex account in Models.";

export const PERSONAL_CLAUDE_UNAVAILABLE_MESSAGE =
  "Puffle couldn't finish this reply because the selected Claude account is unavailable or was disconnected. Reconnect it or pick another Claude account in Models.";

/** Recognizes the router's code and its sentence for the picked Claude account. */
export function isPersonalClaudeUnavailableFailure(code: string, message: string): boolean {
  return code.toLowerCase() === "claude_unavailable"
    || message.toLowerCase().includes("selected claude account")
    || message.toLowerCase().includes("claude subscription is unavailable");
}

/** Recognizes the router's code and the sentence retained inside Eve's FatalError. */
export function isPersonalCodexUnavailableFailure(code: string, message: string): boolean {
  return code.toLowerCase() === "codex_unavailable"
    || message.toLowerCase().includes("your saved codex model is unavailable")
    || /selected codex (account|connection).*(disconnected|unavailable|authentication failed|cannot be verified)/i.test(message)
    || /codex connection.*reconnect codex/i.test(message);
}
