import { createHash } from "node:crypto";
import { findChatAgentInvocation, getAutomationDefinitionRun } from "@puffle/memory";
import { createAutomationDefinitionRun, findAutomationDefinitionSlackReplyTargets, listAutomationDefinitions, withActiveTenant, withTenant, writeChatMentionRequestTurn, type AutomationDefinition, type AutomationDefinitionRun, type AutomationDestinationConfig, type VersionedAutomationAdapterConfig } from "@puffle/memory";
import { consoleEnvironment } from "./console-store.ts";
import { automationAgentNameMatches, hasAutomationAgentMention } from "./automation-agent-address.ts";
import { automationDefinitionVisibleTo, directAutomationAdapters } from "./automation-definition-authoring.ts";
import { directAutomationDestinationDeliveryRegistry, type AutomationDestinationDeliveryAdapter } from "./automation-definition-delivery.ts";

export interface AutomationAgentMentionInput {
  orgId: string;
  conversation: VersionedAutomationAdapterConfig;
  message: string;
  deliveryId: string;
  speakerId: string;
  /** The verified console member invoking; they may only reach agents shared with them. */
  invoker?: { principalId: string; clerkOrganizationId: string } | null;
}

interface AgentMatch {
  definition: AutomationDefinition;
  destination: AutomationDestinationConfig;
  request: string;
}

export interface AutomationAgentMentionDependencies {
  findChatInvocation?(orgId: string, sessionId: string, deliveryId: string): Promise<AutomationDefinitionRun | null>;
  list(orgId: string): Promise<AutomationDefinition[]>;
  resolve(destination: AutomationDestinationConfig): AutomationDestinationDeliveryAdapter | null;
  create(input: Parameters<typeof createAutomationDefinitionRun>[0], selectDestinations: (definition: AutomationDefinition) => AutomationDestinationConfig[]): Promise<AutomationDefinitionRun>;
  replies?(input: AutomationAgentMentionInput): Promise<Array<{ automationId: string; destinationId: string }>>;
}

export const directAutomationAgentMentionDependencies: AutomationAgentMentionDependencies = {
  findChatInvocation: async (orgId, sessionId, deliveryId) => await withActiveTenant(orgId, tenant => withTenant(tenant, async () => {
    const receipt = await findChatAgentInvocation(orgId, sessionId, deliveryId);
    return receipt === null ? null : getAutomationDefinitionRun(orgId, receipt.runId);
  })) ?? null,
  list: async orgId => await withActiveTenant(orgId, tenant => withTenant(tenant, () => listAutomationDefinitions(orgId, directAutomationAdapters))) ?? [],
  resolve: directAutomationDestinationDeliveryRegistry.resolve,
  replies: async input => {
    if (input.conversation.type !== "slack" || input.conversation.version !== 1) return [];
    if (!input.conversation.config || typeof input.conversation.config !== "object" || Array.isArray(input.conversation.config)) return [];
    const config = input.conversation.config as { workspace?: unknown; target?: unknown; threadTs?: unknown; targetAliases?: unknown; fileIds?: unknown; connection?: unknown };
    if (typeof config.workspace !== "string" || typeof config.target !== "string" || typeof config.threadTs !== "string"
      || !/^\d{1,20}\.\d{1,20}$/u.test(config.threadTs) || config.connection !== undefined) return [];
    const targetAliases = Array.isArray(config.targetAliases) ? config.targetAliases.filter((alias): alias is string => typeof alias === "string").slice(0, 10) : [];
    const fileIds = Array.isArray(config.fileIds) ? config.fileIds.filter((id): id is string => typeof id === "string" && /^F[A-Z0-9]+$/u.test(id)).slice(0, 10) : [];
    const { workspace, target, threadTs } = config;
    return await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => findAutomationDefinitionSlackReplyTargets({
      orgId: input.orgId, workspace, target, threadTs, targetAliases, fileIds
    }))) ?? [];
  },
  create: async (input, selectDestinations) => {
    const run = await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => createAutomationDefinitionRun(input, directAutomationAdapters, selectDestinations)));
    if (!run) throw new Error("Agent organization is unavailable");
    return run;
  }
};

/**
 * A console chat is not a saved destination: every enabled agent can answer
 * there, so the reply destination is synthesized per match and filled with the
 * invoking chat's session id. The member's request is attached to its config
 * when the match is built so the delivery can replay it as the turn's user
 * message.
 */
function chatMentionDestination(conversation: VersionedAutomationAdapterConfig): AutomationDestinationConfig | null {
  if (conversation.type !== "chat" || conversation.version !== 1) return null;
  const config = conversation.config;
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  const target = (config as { target?: unknown }).target;
  return typeof target === "string" && target.trim() !== ""
    ? { type: "chat", version: 1, destinationId: "chat", config: { target: target.trim() } }
    : null;
}

function agentMatches(input: AutomationAgentMentionInput, definitions: AutomationDefinition[], resolve: AutomationAgentMentionDependencies["resolve"], replyTargets: Array<{ automationId: string; destinationId: string }> = [], checkAccess = true): AgentMatch[] {
  const text = input.message.normalize("NFKC");
  const named = hasAutomationAgentMention(text);
  const chatDestination = chatMentionDestination(input.conversation);
  const candidates = definitions.filter(definition => definition.orgId === input.orgId && definition.enabled
    && (!checkAccess || invokerMaySee(input, definition))).flatMap(definition =>
    (named ? automationAgentNameMatches(definition.name, text, definition.legacyName) : [{ start: 0, end: 0 }]).flatMap(mention => {
      if (chatDestination !== null) return named ? [{ definition, destination: chatDestination, mention }] : [];
      return definition.destinations.flatMap(destination => {
        if (!named && !replyTargets.some(reply => reply.automationId === definition.automationId && reply.destinationId === destination.destinationId)) return [];
        if (destination.type !== input.conversation.type || destination.version !== input.conversation.version) return [];
        const reply = resolve(destination)?.replyDestination?.(destination, input.conversation);
        return reply ? [{ definition, destination: reply, mention }] : [];
      });
    })
  );
  const longest = candidates.filter(candidate => !candidates.some(other =>
    other.mention.start === candidate.mention.start && other.mention.end > candidate.mention.end
  ));
  const agents = new Map<string, AgentMatch>();
  for (const candidate of longest) {
    const key = `${candidate.definition.automationId}:${candidate.destination.destinationId}`;
    const request = text.slice(0, candidate.mention.start).concat(text.slice(candidate.mention.end)).trim().replace(/^[,;:]+\s*/u, "") || "Run your saved task.";
    agents.set(key, {
      definition: candidate.definition,
      destination: chatDestination === null
        ? candidate.destination
        : { ...candidate.destination, config: { ...(candidate.destination.config as Record<string, unknown>), request, speakerId: input.speakerId } },
      request
    });
  }
  return [...agents.values()];
}

/** A speaker with no verified member reaches only agents saved before owners were recorded. */
function invokerMaySee(input: AutomationAgentMentionInput, definition: AutomationDefinition): boolean {
  if (input.invoker === undefined) return true;
  return input.invoker === null ? !definition.owner : automationDefinitionVisibleTo(definition, input.invoker);
}

export type AutomationAgentMentionResult =
  | { kind: "unmatched" }
  | { kind: "forbidden" }
  | { kind: "ambiguous" }
  | { kind: "queued"; runId: string; automationId: string; agentName: string };

export function automationAgentMentionDeliveryId(conversation: VersionedAutomationAdapterConfig, destinationId: string, deliveryId: string): string {
  return createHash("sha256").update(JSON.stringify([
    conversation.type, conversation.version, destinationId, deliveryId
  ])).digest("hex");
}

async function writeMentionRequestTurn(run: AutomationDefinitionRun): Promise<void> {
  const destination = run.definition.destinations.find(entry => entry.type === "chat" && entry.version === 1);
  if (destination === undefined) return;
  const chatSessionId = (destination.config as { target: string }).target;
  const message = (run.occurrence.payload as { message: string }).message;
  await withActiveTenant(run.orgId, tenant => withTenant(tenant, () => writeChatMentionRequestTurn({
    orgId: run.orgId,
    environment: consoleEnvironment(),
    chatSessionId,
    turnId: `chat-mention-request:${run.occurrence.deliveryId}`,
    message
  })));
}

export async function recoverChatAgentMention(orgId: string, sessionId: string, deliveryId: string,
  dependencies = directAutomationAgentMentionDependencies
): Promise<{ runId: string; automationId: string; agentName: string } | null> {
  const accepted = await dependencies.findChatInvocation?.(orgId, sessionId, deliveryId);
  if (!accepted) return null;
  await writeMentionRequestTurn(accepted);
  return { runId: accepted.runId, automationId: accepted.automationId, agentName: accepted.definition.name };
}

/** orgId and conversation come from a verified inbound adapter, never model input. */
export async function enqueueAutomationAgentMention(input: AutomationAgentMentionInput, dependencies = directAutomationAgentMentionDependencies): Promise<AutomationAgentMentionResult> {
  const chat = chatMentionDestination(input.conversation);
  if (chat !== null) {
    const accepted = await recoverChatAgentMention(input.orgId, (chat.config as { target: string }).target,
      automationAgentMentionDeliveryId(input.conversation, chat.destinationId, input.deliveryId), dependencies);
    if (accepted) return { kind: "queued", ...accepted };
  }
  const named = hasAutomationAgentMention(input.message);
  const replyTargets = named ? [] : await dependencies.replies?.(input) ?? [];
  if (!named && replyTargets.length === 0) return { kind: "unmatched" };
  const definitions = await dependencies.list(input.orgId);
  const matches = agentMatches(input, definitions, dependencies.resolve, replyTargets);
  if (matches.length === 0) {
    // A plain reply in a thread the speaker can't use goes to Puffle as usual.
    return named && input.invoker !== undefined && agentMatches(input, definitions, dependencies.resolve, replyTargets, false).length > 0
      ? { kind: "forbidden" }
      : { kind: "unmatched" };
  }
  if (matches.length !== 1) return { kind: "ambiguous" };
  const match = matches[0]!;
  const deliveryId = automationAgentMentionDeliveryId(input.conversation, match.destination.destinationId, input.deliveryId);
  const run = await dependencies.create({
    orgId: input.orgId,
    automationId: match.definition.automationId,
    occurrence: {
      deliveryId,
      source: "agent-mention",
      event: "invoked",
      occurredAt: new Date().toISOString(),
      payload: { request: match.request, message: input.message, speakerId: input.speakerId, destinationId: match.destination.destinationId, conversation: input.conversation }
    }
  }, definition => {
    const current = agentMatches(input, [definition], dependencies.resolve, replyTargets);
    if (definition.name !== match.definition.name || current.length !== 1 || current[0]!.destination.destinationId !== match.destination.destinationId) throw new Error("Agent destination changed before invocation");
    return [current[0]!.destination];
  });
  await writeMentionRequestTurn(run);
  return { kind: "queued", runId: run.runId, automationId: run.automationId, agentName: run.definition.name };
}
