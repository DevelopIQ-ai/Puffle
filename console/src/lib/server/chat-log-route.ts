import {
  chatLogLineageRevoked,
  openChatLog,
  readCurrentTurnAuthority,
  type ChatLogEntry,
  type ChatLogSkeletonEntry
} from "@puffle/memory";
import { NextResponse } from "next/server";
import {
  chatPermission,
  continuedChatId,
  getReadableChatLineage,
  type ConsoleCaller,
  type ConsoleIncidentDiagnostics
} from "@/lib/server/console";
import type { ChatHistoryTiming } from "@/lib/server/chat-history-timing";
import { namespacedTurnId } from "@/lib/server/chat-turn-id";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

export const NO_STORE = { "cache-control": "private, no-store" } as const;

export function chatLogNotFound(reason: string): Response {
  console.warn("chat log unavailable", { reason });
  return NextResponse.json({ ok: false, error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store" }
  });
}

/**
 * The same authorization as the messages route: permission, a readable
 * lineage, a retired id redirected to its continuation, and a known
 * environment. The chat key comes only from the verified chat row.
 */
export async function authorizeChatLog(input: {
  readonly request: Request;
  readonly orgId: string;
  readonly caller: ConsoleCaller;
  readonly sessionId: string;
  readonly path: "log" | "log/entries";
  /** Attaches the authorized chat to the route's incident scope, once permission is known. */
  readonly attachChat: (permission: Parameters<ConsoleIncidentDiagnostics["chat"]>[1]) => void;
  /** Records the same server stages the messages route reports for a measured chat open. */
  readonly timing?: ChatHistoryTiming;
}): Promise<Response | {
  readonly orgId: string;
  readonly environment: string;
  readonly chatKey: string;
  readonly chatSessionId: string;
}> {
  const { request, orgId, caller, sessionId, timing } = input;
  const measure = <T>(stage: "permission" | "lineage" | "history", work: () => Promise<T>) =>
    timing === undefined ? work() : timing.measure(stage, work);
  if (!SESSION_ID.test(sessionId)) {
    return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
  }
  const permission = await measure("permission", () => chatPermission(orgId, caller, sessionId));
  if (permission === "none" || permission === "unclaimed") return chatLogNotFound(`permission_${permission}`);
  timing?.enable();
  input.attachChat(permission);
  const chat = await measure("lineage", () => getReadableChatLineage(orgId, caller, sessionId));
  if (chat === null || chat.sessionId !== sessionId) {
    const continuation = await continuedChatId(orgId, sessionId);
    if (continuation !== null) {
      return NextResponse.redirect(
        new URL(`/api/chats/${encodeURIComponent(continuation)}/${input.path}${new URL(request.url).search}`, request.url),
        { status: 308, headers: { "cache-control": "no-store" } }
      );
    }
    return chatLogNotFound("lineage_unavailable");
  }
  if (chat.environment === null) {
    return NextResponse.json({ ok: false, error: "environment_unresolved" }, {
      status: 409,
      headers: { "cache-control": "no-store" }
    });
  }
  const sourceSessionIds = [...chat.priorSessionIds, chat.sessionId];
  // A deleted chat's sessions stay unreadable through any lineage that kept them.
  const environment = chat.environment;
  if (await measure("lineage", () => chatLogLineageRevoked({ orgId, environment, sourceSessionIds }))) {
    return chatLogNotFound("revoked");
  }
  // The first open of a chat copies its stored turns into the log, so it counts as history.
  const chatKey = await measure("history", () => openChatLog({
    orgId,
    environment,
    sessionId: chat.sessionId,
    sourceSessionIds
  }));
  if (chatKey === null) return chatLogNotFound("chat_missing");
  return { orgId, environment: chat.environment, chatKey, chatSessionId: chat.sessionId };
}

export type ChatLogCurrentTurn = NonNullable<Awaited<ReturnType<typeof readCurrentTurnAuthority>>> & { readonly sessionId: string };

/** The settled current turn the log's bodies can prove, read before them so a later turn is never vouched for. */
export async function chatLogCurrentTurn(log: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
}): Promise<ChatLogCurrentTurn | null> {
  const current = await readCurrentTurnAuthority({
    orgId: log.orgId, environment: log.environment, chatSessionId: log.chatSessionId
  });
  return current === null ? null : { ...current, sessionId: log.chatSessionId };
}

/** A skeleton row: everything the browser needs to place an entry before its body loads. */
export function chatLogSkeletonJson(entry: ChatLogSkeletonEntry) {
  return {
    entryKey: entry.entryKey,
    kind: entry.kind,
    ...(entry.sourceSessionId !== null && entry.sourceTurnId !== null
      ? { id: namespacedTurnId(entry.sourceSessionId, entry.sourceTurnId) }
      : {}),
    sourceSessionId: entry.sourceSessionId,
    turnId: entry.sourceTurnId,
    turnSequence: entry.turnSequence,
    state: entry.kind === "turn" && entry.state === null ? "running" : entry.state,
    terminalAt: entry.terminalAt?.toISOString() ?? null,
    sortAt: entry.sortAt.toISOString(),
    changeSeq: entry.changeSeq,
    payloadBytes: entry.payloadBytes
  };
}

/**
 * The messages route's turn shape plus the log fields, so the existing turn
 * parser reads it. The chat's proven current turn carries the same current
 * proof the messages route gives it.
 */
export function chatLogEntryJson(entry: ChatLogEntry, current: ChatLogCurrentTurn | null = null) {
  const proven = current !== null && entry.state !== null && entry.kind !== "ending" && entry.kind !== "agent_reply"
    && entry.sourceSessionId === current.sessionId && entry.sourceTurnId === current.turnId;
  return {
    ...chatLogSkeletonJson(entry),
    ...(proven ? { sourceTurnSequence: current.sequence, authoritativeAt: current.at.toISOString() } : {}),
    payload: entry.payload
  };
}

/** Keeps whole entries in order until the next one would pass the byte budget. The first always fits. */
export function withinByteBudget<T extends { readonly payloadBytes: number }>(entries: readonly T[], budget: number): T[] {
  const kept: T[] = [];
  let bytes = 0;
  for (const entry of entries) {
    if (kept.length > 0 && bytes + entry.payloadBytes > budget) break;
    kept.push(entry);
    bytes += entry.payloadBytes;
  }
  return kept;
}
