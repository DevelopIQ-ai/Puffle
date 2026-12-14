import { AUTOMATION_PAYLOAD_LIMIT } from "./system-catalog.ts";

/** Reject unbounded or non-JSON trigger data before it becomes durable run input. */
export function validateAutomationPayload(payload: unknown): unknown {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(payload); } catch { throw new Error("Trigger payload must be JSON serializable."); }
  if (encoded === undefined) throw new Error("Trigger payload must be JSON serializable.");
  if (Buffer.byteLength(encoded) > AUTOMATION_PAYLOAD_LIMIT) throw new Error(`Trigger payload must be at most ${AUTOMATION_PAYLOAD_LIMIT} bytes.`);
  return payload;
}
