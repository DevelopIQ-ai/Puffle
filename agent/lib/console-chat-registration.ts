import { recordSessionOwner } from "@puffle/memory";
import type { SessionAuthContext, SessionContext } from "eve/context";
import { rememberConsoleChat } from "./chat-scope";
import type { ChatOrigin } from "./chat-origin";
import { noteChatRunWrite, reportSessionChatRunStatus, shouldWriteChatRunTransition, waitForSessionChatRunStatusWrites } from "./console-run-status";
import { advanceChatRunStatus, recordChatTurnCancellation, setChatRunStatus, type ChatRunStatus, type ChatTerminalEvent } from "./console-store";
import { memberId, requireOrgCaller, withOrgScope } from "./org";
import { consoleChatOwnerOptions } from "./console-chat-visibility.ts";

function ownerOf(ctx: SessionContext): SessionAuthContext | null | undefined {
  const initiator = ctx.session.auth.initiator;
  const current = ctx.session.auth.current;
  return typeof initiator?.attributes?.clerkUserId === "string"
    ? initiator
    : typeof current?.attributes?.clerkUserId === "string"
      ? current
      : initiator ?? current;
}

/**
 * Registers any verified channel session in the console's generic chat index.
 * Eve remains the transcript owner. This only supplies discoverability,
 * ownership, run state, and presentation metadata to the console.
 */
export async function registerConsoleChatTurn(
  ctx: SessionContext,
  sequence: number,
  origin: ChatOrigin,
  options: { chat?: boolean } = {}
): Promise<void> {
  const principal = ownerOf(ctx);
  if (principal === null || principal === undefined) return;
  const { orgId } = requireOrgCaller(ctx);
  const principalId = memberId({
    principalId: principal.principalId,
    clerkUserId: typeof principal.attributes.clerkUserId === "string"
      ? principal.attributes.clerkUserId
      : undefined
  });

  rememberConsoleChat(ctx.session.id);
  await recordSessionOwner(ctx.session.id, orgId, principalId, { ...options, ...consoleChatOwnerOptions(principal) });
  noteChatRunWrite(ctx.session.id, "running", sequence);

  const initiator = ctx.session.auth.initiator ?? ctx.session.auth.current;
  const draftKey = typeof initiator?.attributes.consoleDraftKey === "string"
    ? initiator.attributes.consoleDraftKey
    : null;
  reportSessionChatRunStatus(ctx.session.id, () => withOrgScope(ctx, async () => {
    await setChatRunStatus(
      orgId,
      ctx.session.id,
      "running",
      sequence,
      principalId,
      draftKey,
      origin
    );
  }));
}

/**
 * Reports a mid-turn or terminal status for an already-registered console
 * chat. Unlike registration it never creates a row: a session nothing claimed
 * stays out of the sidebar. A session without a verified org principal has no
 * org database to write into, so it is skipped rather than erroring a channel
 * event path eve runs inside its own event append.
 */
export function reportChatRunTransition(ctx: SessionContext, status: ChatRunStatus, sequence: number, terminalEvent?: ChatTerminalEvent): void {
  let orgId: string;
  try {
    ({ orgId } = requireOrgCaller(ctx));
  } catch {
    return;
  }
  const sessionId = ctx.session.id;
  if (!shouldWriteChatRunTransition(sessionId, status, sequence)) return;
  reportSessionChatRunStatus(sessionId, () => withOrgScope(ctx, async () => {
    await advanceChatRunStatus(orgId, sessionId, status, sequence,
      terminalEvent === undefined ? undefined : {
        ...terminalEvent,
        turnId: terminalEvent.turnId === "" ? `turn_${sequence}` : terminalEvent.turnId
      });
  }));
}

/** Await the confirmed cancellation receipt in the channel's terminal event handler. */
export async function recordConsoleChatCancellation(ctx: SessionContext, sequence: number): Promise<void> {
  let orgId: string;
  try {
    ({ orgId } = requireOrgCaller(ctx));
  } catch {
    return;
  }
  await waitForSessionChatRunStatusWrites(ctx.session.id);
  await withOrgScope(ctx, () => recordChatTurnCancellation(orgId, ctx.session.id, sequence));
}
