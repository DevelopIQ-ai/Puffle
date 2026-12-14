/**
 * How an agent's proposed edit reads on its approval card: one row per changed
 * setting, with the saved value beside the proposed one. Values are shown as
 * plain sentences where the shape is known and as compact JSON otherwise, so
 * the person always sees exactly what would be saved.
 */

import { scheduleLabel, webhookTriggerLabel } from "./automation-editor";

const FIELD_LABELS: Record<string, string> = {
  name: "Name",
  description: "Job",
  standingInstructions: "Instructions",
  trigger: "When it runs",
  destinations: "Where results go",
  model: "Model",
  titleGuidance: "Title style",
  memory: "Notes it keeps"
};

export interface AgentEditRow {
  field: string;
  label: string;
  before: string;
  after: string;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;

function describeTrigger(value: Record<string, unknown>): string | null {
  if (value.type === "manual") return "On demand with an @mention or Run now";
  const config = record(value.config);
  if (value.type === "webhook") return webhookTriggerLabel(value);
  if (value.type !== "schedule" || config === null) return null;
  const zone = typeof config.timezone === "string" ? ` (${config.timezone})` : "";
  if (value.version === 1 && typeof config.cron === "string") return `${scheduleLabel(config.cron)}${zone}`;
  if (value.version === 2 && typeof config.everyDays === "number" && typeof config.time === "string") {
    return `Every ${config.everyDays === 1 ? "day" : `${config.everyDays} days`} at ${config.time}${zone}`;
  }
  return null;
}

/**
 * A destination reads as its friendly names plus every field that decides
 * where results actually go. Names are labels the sender picks, so a changed
 * target, workspace, connection or thread must never hide behind a same name.
 */
const DESTINATION_LABELS = new Set(["channelName", "workspaceName"]);

function describeDestination(value: unknown): string {
  const destination = record(value);
  const config = record(destination?.config);
  if (destination === null || config === null) return JSON.stringify(value);
  const names = [config.channelName, config.workspaceName].filter(name => typeof name === "string" && name !== "");
  const routing = Object.entries(config)
    .filter(([key, field]) => !DESTINATION_LABELS.has(key) && field !== undefined && field !== null && field !== "")
    .map(([key, field]) => `${key} ${typeof field === "string" ? field : JSON.stringify(field)}`);
  return `${String(destination.type)}${names.length > 0 ? ` ${names.join(" in ")}` : ""}${routing.length > 0 ? ` (${routing.join(", ")})` : ""}`;
}

export function describeAgentEditValue(field: string, value: unknown): string {
  if (value === undefined) return "Not set";
  if (typeof value === "string") return value === "" ? "Empty" : value;
  if (field === "trigger") {
    const trigger = record(value);
    const described = trigger === null ? null : describeTrigger(trigger);
    if (described !== null) return described;
  }
  if (field === "destinations" && Array.isArray(value)) {
    return value.length === 0 ? "Kept in agent history" : value.map(describeDestination).join(", ");
  }
  return JSON.stringify(value);
}

export function agentEditRows(changes: Record<string, unknown>, before: Record<string, unknown>): AgentEditRow[] {
  return Object.keys(FIELD_LABELS)
    .filter(field => changes[field] !== undefined)
    .map(field => ({
      field,
      label: FIELD_LABELS[field]!,
      before: describeAgentEditValue(field, before[field]),
      after: describeAgentEditValue(field, changes[field])
    }));
}
