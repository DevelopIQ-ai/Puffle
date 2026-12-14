import * as memory from "@puffle/memory";
import { findTenant, readStoredTerminalTranscriptTurnPage, requireControlPlaneConfigured, TERMINAL_TURN_PROJECTION_VERSION, withTenantDatabase } from "@puffle/memory";
import { continuedChatId, getConsoleChatDraftSession, getConsoleChatSummary, getTrustedConsoleChatLineage, type ConsoleChatLineage } from "../../../../agent/lib/console-store";
import { chatPermission, currentCaller } from "./console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const PAGE_TURNS = 100;
const PAGE_BYTES = 1024 * 1024;
/** A published chat is read whole; past this it is cut to its newest turns. */
export const PUBLISHED_CHAT_TURN_LIMIT = 500;
/** A copy carries a chat's whole history, so a chat longer than this cannot be copied. */
export const CHAT_COPY_TURN_LIMIT = 5000;

export interface PublishedChat {
  readonly orgId: string;
  readonly chat: ConsoleChatLineage & { readonly environment: string };
}

/**
 * Runs `work` in the tenant of a chat its owner published to anyone with the
 * link. Every session in the chat's lineage must be published by the same
 * owner and none may have read their private content, so a session id alone
 * never opens a chat. Null when the chat is not published.
 */
export async function withPublishedChat<T>(sessionId: string, work: (published: PublishedChat) => Promise<T>): Promise<T | null> {
  requireControlPlaneConfigured();
  if (!SESSION_ID.test(sessionId)) return null;
  return memory.withReadScope(async () => {
    const owner = await memory.sessionOwnerIdentity(sessionId);
    if (owner === null || !memory.sessionPublished(owner)) return null;
    const tenant = await findTenant(owner.tenantId);
    if (tenant === null || tenant.status !== "active") return null;
    return withTenantDatabase(tenant.postgresUrl, async () => {
      // A link to a session the owner has since continued opens the chat that absorbed it.
      const current = await continuedChatId(tenant.tenantId, sessionId) ?? sessionId;
      const chat = await getTrustedConsoleChatLineage(tenant.tenantId, current);
      if (chat === null || chat.sessionId !== current || chat.environment === null) return null;
      const owners = await memory.sessionOwnerIdentities([...chat.priorSessionIds, chat.sessionId]);
      if (owners.length !== chat.priorSessionIds.length + 1) return null;
      if (owners.some((source) => !memory.sessionPublished(source) || source.tenantId !== owner.tenantId
        || source.principalId !== owner.principalId)) return null;
      return work({ orgId: tenant.tenantId, chat: { ...chat, environment: chat.environment } });
    });
  });
}

/** Whether anyone with the link may read this chat, with the same checks as reading it. */
export async function chatPublished(sessionId: string): Promise<boolean> {
  return await withPublishedChat(sessionId, async () => true) === true;
}

/** Whether a signed-in caller already reads this chat in their own workspace. */
export async function callerReadsChat(sessionId: string): Promise<boolean> {
  const caller = await currentCaller().catch(() => null);
  if (caller === null) return false;
  const permission = await chatPermission(caller.orgId, caller, sessionId);
  return permission !== "none";
}

export type PublishedChatTurns = Awaited<ReturnType<typeof readPublishedChatTurns>>;

/** The published chat's finished turns, oldest first. */
export async function readPublishedChatTurns({ orgId, chat }: PublishedChat, limit = PUBLISHED_CHAT_TURN_LIMIT) {
  const lineage = [...chat.priorSessionIds, chat.sessionId];
  const turns: Awaited<ReturnType<typeof readStoredTerminalTranscriptTurnPage>>["turns"][number][] = [];
  let cursor: Parameters<typeof readStoredTerminalTranscriptTurnPage>[0]["cursor"] = null;
  let complete = true;
  let truncated = false;
  for (;;) {
    const page = await readStoredTerminalTranscriptTurnPage({
      orgId,
      environment: chat.environment,
      chatSessionId: chat.sessionId,
      sourceSessionIds: [...lineage].reverse(),
      projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
      cursor,
      limit: PAGE_TURNS,
      byteBudget: PAGE_BYTES
    });
    if (page.revoked) return null;
    complete &&= page.complete;
    turns.push(...page.turns);
    const more = page.hasMore && page.nextPosition !== null;
    if (turns.length > limit || (more && turns.length === limit)) {
      truncated = true;
      break;
    }
    if (!more) break;
    cursor = page.nextPosition;
  }
  return { complete, truncated, turns: turns.slice(0, limit).reverse() };
}

/** Every session a published chat's own uploads can be saved under, including the draft it started as. */
export async function publishedUploadSources({ orgId, chat }: PublishedChat): Promise<string[]> {
  const summary = await getConsoleChatSummary(orgId, chat.sessionId);
  const draftKey = summary?.draftKey;
  const draftSession = draftKey === undefined ? null : await getConsoleChatDraftSession(orgId, draftKey);
  return [...new Set([
    ...chat.priorSessionIds,
    chat.sessionId,
    ...(draftKey === undefined ? [] : [draftKey]),
    ...(draftSession === null ? [] : [draftSession])
  ])];
}
