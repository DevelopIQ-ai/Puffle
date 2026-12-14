/**
 * Automation runs start from a model-facing envelope (`<tenant_action>` plus
 * `<untrusted_trigger_data>`) that names what fired the run and carries the raw
 * trigger payload. The agent needs that structure; the transcript needs plain
 * English. This parses the envelope into the fields a friendly card displays,
 * and returns null for anything that is not the automation envelope so no
 * ordinary message changes shape.
 */
import { stripAutomationRunPreamble } from "../../../agent/lib/automation-message";

export interface AutomationTriggerMessage {
  readonly instructions: string;
  readonly source?: string;
  readonly event?: string;
  readonly occurredAt?: string;
  readonly payload?: unknown;
  readonly repairAttempt?: number;
  readonly repairReason?: string;
}

const ENVELOPE = /^<tenant_action>\s*([\s\S]*?)\s*<\/tenant_action>\s*([\s\S]*)$/u;
const TRIGGER_DATA = /<untrusted_trigger_data>\s*([\s\S]*?)\s*<\/untrusted_trigger_data>/u;
const RECOVERY = /<(agent|automation)_recovery>([\s\S]*?)<\/\1_recovery>/u;
const REPAIR_ATTEMPT = /autonomous repair attempt\s+(\d+)\.\s*The previous attempt ended with\s+([^.]+)/u;

export function parseAutomationTriggerMessage(text: string): AutomationTriggerMessage | null {
  // The runtime puts fixed lines ahead of the envelope (a new or resumed
  // occurrence, and when the run started); they are not part of what fired it.
  text = stripAutomationRunPreamble(text);
  const outer = ENVELOPE.exec(text);
  if (outer === null || outer[1] === undefined || outer[2] === undefined) return null;
  const data = TRIGGER_DATA.exec(outer[2]);
  if (data === null || data[1] === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data[1]);
  } catch {
    return null;
  }
  const trigger = asRecord(parsed);
  const recovery = RECOVERY.exec(outer[2])?.[2];
  const repair = recovery === undefined ? undefined : REPAIR_ATTEMPT.exec(recovery);
  return {
    instructions: outer[1],
    ...(typeof trigger?.source === "string" ? { source: trigger.source } : {}),
    ...(typeof trigger?.event === "string" ? { event: trigger.event } : {}),
    ...(typeof trigger?.occurredAt === "string" ? { occurredAt: trigger.occurredAt } : {}),
    ...(trigger?.payload === undefined ? {} : { payload: trigger.payload }),
    ...(repair !== null && repair !== undefined
      ? { repairAttempt: Number(repair[1]), repairReason: repair[2]!.trim() }
      : {})
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
