import { z } from "zod";
import type { AutomationDefinition } from "@puffle/memory";
import { scheduleLabel } from "./schedule-label.ts";
import {
  AGENT_CREATION_RECEIPT_LIMITS,
  type AgentCreationReceipt
} from "./agent-creation-receipt-display.ts";

const receiptText = z.string().trim().min(1).max(AGENT_CREATION_RECEIPT_LIMITS.text);
const receiptField = z.object({
  label: z.string().trim().min(1).max(AGENT_CREATION_RECEIPT_LIMITS.fieldLabel),
  value: receiptText
}).strict();
const httpsUrl = z.string().trim().max(AGENT_CREATION_RECEIPT_LIMITS.url).url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && url.username === "" && url.password === "";
}, {
  message: "Webhook configuration links must use HTTPS without embedded credentials"
});

export const agentWebhookSetupInput = z.object({
  service: z.string().trim().min(1).max(AGENT_CREATION_RECEIPT_LIMITS.fieldLabel),
  configurationUrl: httpsUrl.optional(),
  steps: z.array(receiptText).min(1).max(AGENT_CREATION_RECEIPT_LIMITS.stepCount),
  fields: z.array(receiptField).max(AGENT_CREATION_RECEIPT_LIMITS.fieldCount).default([])
}).strict();

export type AgentWebhookSetupInput = z.infer<typeof agentWebhookSetupInput>;

type CreatedAgent = Pick<AutomationDefinition, "name" | "description" | "trigger" | "destinations" | "model"> & { agentId: string; enabled?: boolean; avatarTone?: AutomationDefinition["avatarTone"]; avatarShape?: AutomationDefinition["avatarShape"]; webhookEndpointCreated?: true };

interface CreatedWebhookEndpoint {
  signingRequired: boolean;
}

export function createAgentCreationReceipt(input: {
  agent: CreatedAgent;
  webhookEndpoint?: CreatedWebhookEndpoint;
  webhookSetup?: AgentWebhookSetupInput;
}): AgentCreationReceipt {
  const agent = { id: input.agent.agentId, name: input.agent.name };
  const details = [
    ...(input.agent.description ? [{ label: "Job", value: fitDetail(input.agent.description) }] : []),
    { label: "Trigger", value: fitDetail(triggerSummary(input.agent.trigger)) },
    { label: "Delivers to", value: input.agent.destinations.length === 0 ? "Agent run history" : destinationsSummary(input.agent.destinations) },
    { label: "Model", value: input.agent.model }
  ];
  if (input.agent.trigger.type === "webhook") {
    if (input.webhookEndpoint === undefined || input.webhookSetup === undefined) {
      throw new Error("webhook creation receipt requires its endpoint and setup instructions");
    }
    if (input.agent.webhookEndpointCreated !== true) {
      return { kind: "active", agent, details, ...enabledState(input.agent), ...(input.agent.avatarTone === undefined ? {} : { avatarTone: input.agent.avatarTone }), ...(input.agent.avatarShape === undefined || input.agent.avatarShape === "puffle" ? {} : { avatarShape: input.agent.avatarShape }) };
    }
    return {
      kind: "webhook_setup_required",
      agent,
      ...input.webhookSetup,
      requestMode: input.webhookEndpoint.signingRequired ? "signed" : "unsigned"
    };
  }

  return { kind: "active", agent, details, ...enabledState(input.agent), ...(input.agent.avatarTone === undefined ? {} : { avatarTone: input.agent.avatarTone }), ...(input.agent.avatarShape === undefined || input.agent.avatarShape === "puffle" ? {} : { avatarShape: input.agent.avatarShape }) };
}

function enabledState(agent: CreatedAgent): { enabled?: boolean } {
  return agent.enabled === undefined ? {} : { enabled: agent.enabled };
}

// A destination summary names the recipient, not just the adapter, so the
// person can check where results go from the creation card alone.
const DESTINATION_SERVICE: Record<string, string> = { slack: "Slack", email: "Email", webhook: "Webhook" };

/** One destination as a person names it: "Slack #reports", "Email kush@puffle.ai". */
function destinationSummary(destination: AutomationDefinition["destinations"][number]): string {
  const config = destination.config as { channelName?: unknown; target?: unknown; host?: unknown };
  const service = DESTINATION_SERVICE[destination.type] ?? destination.type;
  const text = (value: unknown) => typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
  if (destination.type === "slack") {
    const name = text(config.channelName) ?? text(config.target);
    if (name === undefined) return service;
    // An ID (C…, G…, D…, U…) stays as it is; a channel name reads as #name.
    return /^[CGDU][A-Z0-9]{5,}$/u.test(name) ? `${service} ${name}` : `${service} #${name.replace(/^#/u, "")}`;
  }
  const target = text(config.target) ?? text(config.host);
  return target === undefined ? service : `${service} ${target}`;
}

// The delivery line stays inside the field bound: recipients that would
// overflow collapse into a "+N more" tail instead of dropping the receipt.
function destinationsSummary(destinations: AutomationDefinition["destinations"]): string {
  const parts = destinations.map(destinationSummary);
  let summary = parts[0] ?? "";
  let shown = 1;
  for (const part of parts.slice(1)) {
    // Reserve room for ", +N more" when the whole list will not fit.
    if (summary.length + part.length + 2 > AGENT_CREATION_RECEIPT_LIMITS.text - 16) break;
    summary += `, ${part}`;
    shown += 1;
  }
  if (shown < parts.length) return `${summary}, +${parts.length - shown} more`;
  return fitDetail(summary);
}

/**
 * A detail cut to the card's text bound. A value past the bound would make the
 * whole creation card unreadable, so a long one ends in "..." instead.
 */
function fitDetail(value: string): string {
  return value.length > AGENT_CREATION_RECEIPT_LIMITS.text - 3
    ? `${value.slice(0, AGENT_CREATION_RECEIPT_LIMITS.text - 3)}...`
    : value;
}

function triggerSummary(trigger: AutomationDefinition["trigger"]): string {
  if (trigger.type === "manual") return "On demand with an @mention or Run now";
  if (trigger.type === "schedule" && trigger.version === 1) {
    const config = trigger.config as { cron?: string; timezone?: string };
    return scheduleLabel(config.cron, config.timezone ?? "UTC");
  }
  if (trigger.type === "schedule" && trigger.version === 2) {
    const config = trigger.config as { everyDays?: number; time?: string; timezone?: string };
    const days = config.everyDays === 1 ? "day" : `${config.everyDays ?? "?"} days`;
    return `Every ${days} at ${config.time ?? "?"} (${config.timezone ?? "UTC"})`;
  }
  if (trigger.type === "drive") return "When a file is added to a drive";
  return "Webhook";
}
