import { replaySessionId } from "../../../../agent/lib/posthog-replay";
import { chatTraceProperties } from "../../../../agent/lib/chat-trace-contract";

/**
 * Validates one batch of browser chat experience events. Only allowlisted kinds
 * pass, and only numeric timings, opaque ids and allowlisted classifications
 * (plus the legacy short code) are kept from
 * each, so a page cannot put text into telemetry.
 */
const KINDS = new Set([
  "attachments_ready",
  "send_dispatched",
  "response_accepted",
  "receipt_received",
  "first_text_event",
  "first_text_painted",
  "first_text_seen",
  "reply_seen",
  "cancelled_while_waiting",
  "resent_while_waiting",
  "tab_hidden_while_waiting",
  "reconnecting",
  "error_shown"
]);
const MAX_EVENTS = 20;

export interface ParsedChatExperienceEvent {
  readonly kind: string;
  readonly properties: Record<string, string | number | boolean>;
}

export function parseChatExperienceEvents(body: unknown): ParsedChatExperienceEvent[] | undefined {
  if (typeof body !== "object" || body === null || !("events" in body) || !Array.isArray(body.events)) return undefined;
  if (body.events.length > MAX_EVENTS) return undefined;
  const parsed: ParsedChatExperienceEvent[] = [];
  for (const raw of body.events) {
    if (typeof raw !== "object" || raw === null) return undefined;
    const record = raw as Record<string, unknown>;
    const kind = record.kind;
    if (kind === "trace") {
      const properties = chatTraceProperties(record.trace);
      if (properties === undefined) return undefined;
      const replay = replaySessionId(record.replaySessionId);
      if (replay) properties.$session_id = replay;
      parsed.push({ kind, properties });
      continue;
    }
    if (typeof kind !== "string" || !KINDS.has(kind)) return undefined;
    const properties: Record<string, string | number> = {};
    const replay = replaySessionId(record.replaySessionId);
    if (replay) properties.$session_id = replay;
    for (const [input, output] of [["sinceSendMs", "since_send_ms"], ["sinceSubmitMs", "since_submit_ms"], ["sinceDispatchMs", "since_dispatch_ms"]] as const) {
      const value = record[input];
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) properties[output] = Math.round(value);
    }
    if (typeof record.turnId === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(record.turnId)) {
      properties.turn_id = record.turnId;
    }
    if (typeof record.deliveryId === "string" && /^[a-zA-Z0-9_:-]{1,128}$/.test(record.deliveryId)) {
      properties.delivery_id = record.deliveryId;
    }
    for (const [input, output, allowed] of [
      ["route", "route", ["send", "queue", "steer"]],
      ["sendType", "send_type", ["first", "follow_up"]],
      ["attachmentType", "attachment_type", ["none", "image", "pdf", "file", "mixed"]]
    ] as const) {
      const value = record[input];
      if (typeof value === "string" && (allowed as readonly string[]).includes(value)) properties[output] = value;
    }
    if (typeof record.code === "string" && /^[a-zA-Z0-9_.:-]{1,64}$/.test(record.code)) {
      properties.code = record.code;
    }
    parsed.push({ kind, properties });
  }
  return parsed;
}
