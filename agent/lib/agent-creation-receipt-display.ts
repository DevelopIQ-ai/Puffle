import type { AgentAvatarShape, AgentAvatarTone } from "@puffle/memory";
import { AGENT_AVATAR_PALETTE, AGENT_AVATAR_SHAPE_FRAMES } from "./automation-agent-avatar-art.ts";

export type AgentCreationReceipt = WebhookSetupReceipt | ActiveAgentReceipt;

export const AGENT_CREATION_RECEIPT_LIMITS = {
  agentId: 128,
  agentName: 160,
  fieldCount: 10,
  fieldLabel: 80,
  stepCount: 8,
  text: 500,
  url: 2_048,
} as const;

export interface AgentReceiptLink {
  id: string;
  name: string;
}

export interface AgentReceiptField {
  label: string;
  value: string;
}

export interface WebhookSetupReceipt {
  kind: "webhook_setup_required";
  agent: AgentReceiptLink;
  service: string;
  configurationUrl?: string;
  requestMode: "signed" | "unsigned";
  steps: string[];
  fields: AgentReceiptField[];
}

export interface ActiveAgentReceipt {
  kind: "active";
  agent: AgentReceiptLink;
  /** The settings chosen or defaulted at creation, shown so they can be corrected. */
  details?: AgentReceiptField[];
  /** False when the agent was saved switched off; absent on receipts written before this was recorded. */
  enabled?: boolean;
  /** The agent's saved colour, so its card can draw it without another request. Absent on older receipts. */
  avatarTone?: AgentAvatarTone;
  /** The agent's character when it is not the default puffle. */
  avatarShape?: AgentAvatarShape;
}

export function readAgentCreationReceipt(toolName: string, output: unknown): AgentCreationReceipt | null {
  if ((toolName !== "agents" && toolName !== "automation") || !isRecord(output) || !isRecord(output.receipt)) return null;
  const receipt = output.receipt;
  const agent = readAgentLink(receipt.agent ?? receipt.automation);
  if (agent === null) return null;

  if (receipt.kind === "active") {
    const details = receipt.details === undefined ? undefined : readFields(receipt.details);
    if (details === null) return null;
    return {
      kind: "active",
      agent,
      ...(details === undefined ? {} : { details }),
      ...(typeof receipt.enabled === "boolean" ? { enabled: receipt.enabled } : {}),
      ...(isAvatarTone(receipt.avatarTone) ? { avatarTone: receipt.avatarTone } : {}),
      ...(isAvatarShape(receipt.avatarShape) ? { avatarShape: receipt.avatarShape } : {})
    };
  }
  if (receipt.kind !== "webhook_setup_required"
    || !boundedText(receipt.service, AGENT_CREATION_RECEIPT_LIMITS.fieldLabel)
    || (receipt.requestMode !== "signed" && receipt.requestMode !== "unsigned")) return null;
  const steps = readStrings(receipt.steps);
  const fields = readFields(receipt.fields);
  if (steps === null || steps.length === 0 || fields === null) return null;
  if (receipt.configurationUrl !== undefined && !httpsUrl(receipt.configurationUrl)) return null;
  return {
    kind: "webhook_setup_required",
    agent,
    service: receipt.service,
    ...(receipt.configurationUrl === undefined ? {} : { configurationUrl: receipt.configurationUrl }),
    requestMode: receipt.requestMode,
    steps,
    fields
  };
}

function readAgentLink(value: unknown): AgentReceiptLink | null {
  return isRecord(value)
    && boundedText(value.id, AGENT_CREATION_RECEIPT_LIMITS.agentId)
    && boundedText(value.name, AGENT_CREATION_RECEIPT_LIMITS.agentName)
    ? { id: value.id, name: value.name }
    : null;
}

function readFields(value: unknown): AgentReceiptField[] | null {
  if (!Array.isArray(value) || value.length > AGENT_CREATION_RECEIPT_LIMITS.fieldCount) return null;
  const fields: AgentReceiptField[] = [];
  for (const item of value) {
    if (!isRecord(item)
      || !boundedText(item.label, AGENT_CREATION_RECEIPT_LIMITS.fieldLabel)
      || !boundedText(item.value, AGENT_CREATION_RECEIPT_LIMITS.text)) return null;
    fields.push({ label: item.label, value: item.value });
  }
  return fields;
}

function readStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)
    || value.length > AGENT_CREATION_RECEIPT_LIMITS.stepCount
    || value.some(item => !boundedText(item, AGENT_CREATION_RECEIPT_LIMITS.text))) return null;
  return value as string[];
}

function isAvatarShape(value: unknown): value is AgentAvatarShape {
  return typeof value === "string" && Object.hasOwn(AGENT_AVATAR_SHAPE_FRAMES, value);
}

function isAvatarTone(value: unknown): value is AgentAvatarTone {
  return typeof value === "string" && Object.hasOwn(AGENT_AVATAR_PALETTE, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function boundedText(value: unknown, maxLength: number): value is string {
  return nonEmpty(value) && value.length <= maxLength;
}

function httpsUrl(value: unknown): value is string {
  if (!boundedText(value, AGENT_CREATION_RECEIPT_LIMITS.url)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}
