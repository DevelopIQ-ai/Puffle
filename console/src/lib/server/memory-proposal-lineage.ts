import { continuedChatId, getTrustedConsoleChatLineage } from "../../../../agent/lib/console-store";

/** Expand only the tenant-verified lineage of this chat, never another chat's proposals. */
export async function memoryProposalSessions(orgId: string, sessionId: string): Promise<readonly string[]> {
  const current = await continuedChatId(orgId, sessionId) ?? sessionId;
  const lineage = await getTrustedConsoleChatLineage(orgId, current);
  return lineage === null ? [sessionId] : [...lineage.priorSessionIds, lineage.sessionId];
}
