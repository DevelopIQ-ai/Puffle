import { Buffer } from "node:buffer";

/** The browser's stable id for a stored turn: eve numbers turns per session, so the source qualifies it. */
export function namespacedTurnId(sourceSessionId: string, turnId: string): string {
  return `turn:v1:${Buffer.from(sourceSessionId).toString("base64url")}:${Buffer.from(turnId).toString("base64url")}`;
}
