import { createHash } from "node:crypto";
import type { AutomationDefinitionRun, VersionedAutomationAdapterConfig } from "@puffle/memory";

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function agentEditConversationId(conversation: VersionedAutomationAdapterConfig): string | null {
  if (conversation.version !== 1) return null;
  const config = record(conversation.config);
  if (typeof config.target !== "string" || !config.target.trim()) return null;
  if (conversation.type === "chat") return config.target;
  if (conversation.type !== "slack" || config.connection !== undefined
    || typeof config.workspace !== "string" || !config.workspace
    || typeof config.threadTs !== "string" || !/^\d{1,20}\.\d{1,20}$/u.test(config.threadTs)) return null;
  return `slack:${createHash("sha256").update(JSON.stringify([config.workspace, config.target, config.threadTs])).digest("hex")}`;
}

/** Only the inbound adapter's saved context can choose where an edit is approved. */
export function agentEditConversation(run: AutomationDefinitionRun): {
  conversationId: string; speakerId: string; conversation: VersionedAutomationAdapterConfig;
} {
  const payload = record(run.occurrence.payload);
  const saved = payload.conversation;
  const conversation = (saved ?? run.definition.destinations.find(destination => destination.type === "chat")) as VersionedAutomationAdapterConfig | undefined;
  const config = record(conversation?.config);
  const speakerId = payload.speakerId ?? config.speakerId;
  const conversationId = conversation === undefined ? null : agentEditConversationId(conversation);
  if (conversationId === null || typeof speakerId !== "string" || !speakerId) {
    throw new Error("this invocation has no verified conversation for approving an edit");
  }
  if (conversation!.type === "slack" && !speakerId.startsWith(`slack:${String(config.workspace)}:`)) {
    throw new Error("the requester does not belong to this conversation");
  }
  return { conversationId, speakerId, conversation: conversation! };
}
