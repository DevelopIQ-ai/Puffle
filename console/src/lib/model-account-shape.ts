import type { ClaudeSubscriptionAccount, ModelProviderKey } from "./console-api";

/** Whether a saved or read answer is a list of provider keys, so a bad reply is never cached and painted. */
export function isModelProviderKeyList(value: unknown): value is ModelProviderKey[] {
  return Array.isArray(value) && value.every((key) =>
    typeof key === "object" && key !== null && (key.provider === "openai" || key.provider === "anthropic" || key.provider === "openrouter"));
}

/** Whether a saved or read answer is a Claude account, or null for none. */
export function isClaudeSubscriptionAccount(value: unknown): value is ClaudeSubscriptionAccount | null {
  return value === null || (typeof value === "object" && !Array.isArray(value) && typeof (value as { status?: unknown }).status === "string");
}
