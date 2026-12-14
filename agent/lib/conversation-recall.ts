import { isTranscriptPath, markSessionOwnerOnly, sessionOwnerIdentity, sessionSharedWith, type SessionOwner } from "@puffle/memory";
import { WEB_CHAT_ORIGIN } from "./chat-origin.ts";
import { getConsoleChatSummary } from "./console-store.ts";
import { requireOrgCaller, type OrgScopedContext } from "./org.ts";
import { authorizeAutomationOwner, isAutomationPrincipal } from "./automation-run-auth.ts";
import { memoryFor } from "./memory.ts";

export class ConversationRecallUnavailableError extends Error {
  constructor() {
    super("Conversation access could not be verified. Retry before concluding that history is missing.");
    this.name = "ConversationRecallUnavailableError";
  }
}

export const conversationRecallUnavailable = {
  status: "unavailable" as const,
  reason: "conversation_authorization_unavailable" as const,
  detail: "Conversation access could not be verified. Retry before concluding that history is missing."
};

/** Resolve a reader once per tool call; never cache a run's lease or membership across calls. */
export async function transcriptReader(ctx: OrgScopedContext): Promise<(path: string) => Promise<boolean>> {
  const caller = requireOrgCaller(ctx);
  const currentPrincipal = ctx.session.auth.current;
  const exactUserPrincipalId = currentPrincipal?.principalType === "user"
    && typeof currentPrincipal.principalId === "string"
    && currentPrincipal.principalId.length > 0
    ? currentPrincipal.principalId
    : undefined;
  let clerkUserId = caller.principalType === "user" ? caller.clerkUserId : undefined;
  if (caller.principalType === "service") {
    if (!isAutomationPrincipal(ctx.session.auth.current)) return async () => false;
    try {
      ({ clerkUserId } = await authorizeAutomationOwner(caller.orgId, ctx.session.auth.current));
    } catch {
      throw new ConversationRecallUnavailableError();
    }
  }
  // Recalling a private chat copies its content into this one, so this chat
  // must become private to its owner first. Marked at most once per reader.
  let keptPrivate: Promise<boolean> | undefined;
  const keepCurrentChatPrivate = () => keptPrivate ??= keepSessionPrivate(ctx, caller.orgId);
  const ownsSource = (owner: SessionOwner) =>
    (exactUserPrincipalId !== undefined && owner.principalId === exactUserPrincipalId)
    || (clerkUserId !== undefined && (owner.principalId === clerkUserId || owner.principalId === `clerk:${clerkUserId}`));
  return async (path) => {
    if (!isTranscriptPath(path)) return false;
    const sessionId = /^transcripts\/\d{4}-\d{2}-\d{2}-(.+)\.md$/.exec(path)?.[1];
    if (!sessionId) return false;
    if (ctx.session.id === sessionId) return true;
    const owner = await sessionOwnerIdentity(sessionId);
    if (!owner || owner.tenantId !== caller.orgId) return false;
    // A chat that read its owner's private content is never shared, and its
    // owner recalls it only into a chat that is kept private to them too.
    if (owner.ownerOnly) return ownsSource(owner) && await keepCurrentChatPrivate();
    // Channel principals include their verified workspace and member identity.
    // Let the same person reopen their own conversation across channel threads
    // even when that channel member has no Clerk mapping.
    if (ownsSource(owner)) return true;
    // Another member's chat is recalled only once its owner shared it with
    // this member, and only when it is published to the console.
    if (!clerkUserId || !sessionSharedWith(owner, clerkUserId)) return false;
    return await getConsoleChatSummary(caller.orgId, sessionId) !== null;
  };
}

/**
 * Makes the current chat readable only by its owner before private content
 * enters it. A channel conversation, such as a Slack thread, is read by
 * everyone in it, so it is never made a destination for private content.
 */
async function keepSessionPrivate(ctx: OrgScopedContext, orgId: string): Promise<boolean> {
  const channel = ctx.session.auth.current?.attributes?.chatOriginChannel;
  if (typeof channel === "string" && channel !== WEB_CHAT_ORIGIN.channel) return false;
  if (typeof ctx.session.id !== "string") return false;
  try {
    return await markSessionOwnerOnly(ctx.session.id, orgId);
  } catch {
    return false;
  }
}

export async function canRecallTranscript(ctx: OrgScopedContext, path: string): Promise<boolean> {
  return (await transcriptReader(ctx))(path);
}

export function transcriptPassage(path: string, content: string, offset = 0) {
  const text = content.slice(offset, offset + 12_000);
  const end = offset + text.length;
  return { found: true as const, path, offset, text, totalChars: content.length,
    nextOffset: end < content.length ? end : null };
}

export async function readTranscriptPassage(ctx: OrgScopedContext, path: string, offset = 0) {
  try {
    if (!await canRecallTranscript(ctx, path)) return { found: false as const, path };
  } catch (error) {
    if (error instanceof ConversationRecallUnavailableError) return conversationRecallUnavailable;
    throw error;
  }
  const { orgId } = requireOrgCaller(ctx);
  const content = await memoryFor(orgId).files.read(path);
  return content === null ? { found: false as const, path } : transcriptPassage(path, content, offset);
}
