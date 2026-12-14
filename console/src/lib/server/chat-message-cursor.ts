import { createHash } from "node:crypto";
import { open, seal, type TerminalTurnPageCursor } from "@puffle/memory";

const CURSOR_SCHEMA = "puffle-chat-history-cursor/v1" as const;
const LINEAGE_SCHEMA = "puffle-chat-lineage/v1" as const;
const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

export interface ChatMessageCursorBinding {
  readonly orgId: string;
  readonly chatSessionId: string;
  readonly environment: string;
  readonly projectionVersion: number;
  /** Server-owned lineage in display order, oldest session through active. */
  readonly lineage: readonly string[];
  readonly scope?: "agent-exchanges";
}

interface SealedChatMessageCursor {
  readonly schema: typeof CURSOR_SCHEMA;
  readonly orgId: string;
  readonly chatSessionId: string;
  readonly environment: string;
  readonly projectionVersion: number;
  readonly lineageDigest: string;
  readonly position: TerminalTurnPageCursor;
}

export function chatLineageDigest(lineage: readonly string[], scope?: "agent-exchanges"): string {
  return lineageDigest(lineage, LINEAGE_SCHEMA, scope);
}

function lineageDigest(lineage: readonly string[], schema: string, scope?: "agent-exchanges"): string {
  return createHash("sha256")
    .update(JSON.stringify({ schema, sessions: lineage, ...(scope === undefined ? {} : { scope }) }))
    .digest("base64url");
}

export function encodeChatMessageCursor(
  binding: ChatMessageCursorBinding,
  position: TerminalTurnPageCursor
): string {
  return seal(JSON.stringify({
    schema: CURSOR_SCHEMA,
    orgId: binding.orgId,
    chatSessionId: binding.chatSessionId,
    environment: binding.environment,
    projectionVersion: binding.projectionVersion,
    lineageDigest: chatLineageDigest(binding.lineage, binding.scope),
    position
  } satisfies SealedChatMessageCursor));
}

/** Opens and fully binds a cursor to fresh server-owned chat state. */
export function decodeChatMessageCursor(
  value: string,
  binding: ChatMessageCursorBinding
): TerminalTurnPageCursor | null {
  try {
    const parsed: unknown = JSON.parse(open(value));
    if (!isSealedCursor(parsed)) return null;
    if (parsed.orgId !== binding.orgId
      || parsed.chatSessionId !== binding.chatSessionId
      || parsed.environment !== binding.environment
      || parsed.projectionVersion !== binding.projectionVersion
      || parsed.lineageDigest !== chatLineageDigest(binding.lineage, binding.scope)) {
      return null;
    }
    if (parsed.position.lineageIndex >= binding.lineage.length) return null;
    return parsed.position;
  } catch {
    return null;
  }
}

function isSealedCursor(value: unknown): value is SealedChatMessageCursor {
  if (typeof value !== "object" || value === null) return false;
  const cursor = value as Partial<SealedChatMessageCursor>;
  const position = cursor.position as Partial<TerminalTurnPageCursor> | undefined;
  return cursor.schema === CURSOR_SCHEMA
    && typeof cursor.orgId === "string" && cursor.orgId.length > 0
    && typeof cursor.chatSessionId === "string" && SESSION_ID.test(cursor.chatSessionId)
    && typeof cursor.environment === "string" && cursor.environment.length > 0
    && Number.isSafeInteger(cursor.projectionVersion) && (cursor.projectionVersion ?? 0) > 0
    && typeof cursor.lineageDigest === "string" && cursor.lineageDigest.length > 0
    && typeof position === "object" && position !== null
    && Number.isSafeInteger(position.lineageIndex) && (position.lineageIndex ?? -1) >= 0
    && Number.isSafeInteger(position.turnSequence) && (position.turnSequence ?? -1) >= 0
    && typeof position.turnId === "string" && position.turnId.length > 0;
}
