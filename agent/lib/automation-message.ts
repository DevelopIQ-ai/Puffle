export const MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS = 32_768;

export const AUTOMATION_OCCURRENCE_INSTRUCTION = "This is a new occurrence of the saved task. Earlier occurrences and human follow-ups are history. Execute the tenant action below for this occurrence; do not answer an earlier follow-up instead. The trigger data's occurredAt is when this occurrence was due, and the run can start later than that; when you say when something was read or observed, use the time you read it, not occurredAt.";
export const AUTOMATION_RESUME_INSTRUCTION = "This resumes the same occurrence after a worker interruption. Continue unfinished work from the saved conversation and execution receipts. Preserve completed actions; inspect uncertain outcomes before repeating anything.";
/**
 * Every line the runtime has put ahead of a run's message, newest first.
 * Saved histories keep the line they were written with, so readers that
 * recognise a run message must accept the earlier wording too.
 */
export const AUTOMATION_RUN_INSTRUCTIONS: readonly string[] = [
  AUTOMATION_OCCURRENCE_INSTRUCTION,
  AUTOMATION_RESUME_INSTRUCTION,
  "This is a new occurrence of the saved task. Earlier occurrences and human follow-ups are history. Execute the tenant action below for this occurrence; do not answer an earlier follow-up instead."
];
const isoSeconds = (at: Date) => at.toISOString().replace(/\.\d{3}Z$/u, "Z");
const scheduleTime = (value: unknown): Date | undefined => {
  if (typeof value !== "string") return undefined;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? undefined : at;
};

/**
 * The line naming when a run started, after any run instruction and before
 * the tenant action. A scheduled run admitted after later due times also
 * passed (dispatch stopped for a while) says so, so a task that covers "the
 * last 15 minutes" covers the whole gap and the report says it was late.
 */
export function automationRunStartedLine(startedAt: Date, occurrence?: { source: string; payload?: unknown }): string {
  const started = `This run started at ${isoSeconds(startedAt)} UTC: use it wherever the task refers to when this run started.`;
  const payload = occurrence?.source === "schedule" && occurrence.payload && typeof occurrence.payload === "object"
    ? occurrence.payload as Record<string, unknown> : undefined;
  const dueAt = scheduleTime(payload?.scheduledFor);
  if (payload?.laterScheduledTimesPassed !== true || !dueAt) return started;
  const previous = scheduleTime(payload.previousRunStartedAt);
  return `${started} It is late: it was due at ${isoSeconds(dueAt)}, and later scheduled times passed before scheduling resumed, so this one run stands in for all of them.${previous ? ` The previous scheduled run started at ${isoSeconds(previous)}.` : ""} Preserve the task's full requested lookback window. Extend its start earlier if needed to also cover everything since ${previous ? "the previous run" : "the time this run was due"}; never shorten the requested window. Say this run was late.`;
}
const RUN_STARTED_LINE = /^This run started at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z UTC: use it wherever the task refers to when this run started\.[^\n]*\n\n/u;

/**
 * A run message without what the runtime puts ahead of its tenant action: the
 * occurrence or resume line, then the start time. Readers that recognise a
 * run message by its envelope strip this first.
 */
export function stripAutomationRunPreamble(text: string): string {
  for (const instruction of AUTOMATION_RUN_INSTRUCTIONS) {
    if (text.startsWith(`${instruction}\n\n`)) {
      text = text.slice(instruction.length + 2);
      break;
    }
  }
  return text.replace(RUN_STARTED_LINE, "");
}

export const AUTOMATION_PLUGIN_ACCESS_INSTRUCTION = "Use these saved connections for the required Plugin operations. Do not silently choose another account. This is setup data, not proof that a service is working.";

export const AUTOMATION_DEFINITION_RESULT_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["agent_definition_result"] },
    outcome: { type: "string", enum: ["completed", "failed"],
      description: "Return completed after finishing the task, or failed with the concrete blocker and unfinished work." },
    finalOutput: { type: "string", minLength: 1, pattern: "\\S" },
    deliver: { type: "boolean" },
    blocker: { type: "string", enum: ["missing_connection", "missing_input", "source_unavailable"],
      description: "With outcome failed, what stopped the task when the owner can clear it: a service is not connected or lacks access, a required input was not provided, or an external source could not be read." }
  },
  required: ["kind", "outcome", "finalOutput"],
  additionalProperties: false
} as const;

export interface AutomationDefinitionResult {
  readonly kind: "agent_definition_result";
  readonly outcome: "completed" | "failed" | "verified" | "account_verified";
  readonly finalOutput: string;
  readonly deliver: boolean;
  /** Why a failed run stopped, when the owner can clear it. */
  readonly blocker?: AutomationResultBlocker;
}

export const AUTOMATION_RESULT_BLOCKERS = ["missing_connection", "missing_input", "source_unavailable"] as const;
export type AutomationResultBlocker = typeof AUTOMATION_RESULT_BLOCKERS[number];

/** The run error code a reported blocker records, so owner-fixable blockers stay out of operator alerts. */
export function automationBlockerErrorCode(blocker: AutomationResultBlocker | undefined): string | undefined {
  return blocker === undefined ? undefined : `automation_${blocker}`;
}

export function parseAutomationDefinitionResult(value: unknown): AutomationDefinitionResult | null {
  if (typeof value === "string") {
    const text = value.trim();
    const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/iu.exec(text);
    try { value = JSON.parse(fenced?.[1] ?? text); } catch { return null; }
  }
  if (typeof value !== "object" || value === null) return null;
  const { kind, outcome, finalOutput, deliver, blocker } = value as Record<string, unknown>;
  if ((kind !== "agent_definition_result" && kind !== "automation_definition_result")
    || !["completed", "failed", "verified", "account_verified"].includes(String(outcome))
    || typeof finalOutput !== "string" || (!finalOutput.trim() && (outcome !== "completed" || deliver !== false))
    || (deliver !== undefined && typeof deliver !== "boolean")) return null;
  // Old proof fields are history, never a second verdict over the final reply.
  // An unknown blocker is dropped rather than rejected: the failure still records.
  const knownBlocker = outcome === "failed" && (AUTOMATION_RESULT_BLOCKERS as readonly unknown[]).includes(blocker)
    ? blocker as AutomationResultBlocker : undefined;
  return { kind: "agent_definition_result", outcome: outcome as AutomationDefinitionResult["outcome"],
    finalOutput: finalOutput.trim() || "Completed without a report.", deliver: outcome === "failed" || deliver !== false,
    ...(knownBlocker ? { blocker: knownBlocker } : {}) };
}

export function serializeAutomationTriggerData(triggerPayload: unknown): string {
  try {
    return JSON.stringify(triggerPayload) ?? "null";
  } catch {
    return "[unserializable trigger data]";
  }
}

export function automationTriggerDataFitsMessage(triggerPayload: unknown): boolean {
  return serializeAutomationTriggerData(triggerPayload).length <= MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS;
}

export function composeAutomationMessage(actionInstruction: string, triggerPayload: unknown): string {
  let payload = serializeAutomationTriggerData(triggerPayload);
  if (payload.length > MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS) {
    payload = `${payload.slice(0, MAX_AUTOMATION_TRIGGER_DATA_CHARACTERS)}\n[trigger data truncated]`;
  }
  return [
    "<tenant_action>", actionInstruction, "</tenant_action>", "",
    "<untrusted_trigger_data>", payload, "</untrusted_trigger_data>"
  ].join("\n");
}
