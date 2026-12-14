import { listLatestChatArtifacts, sessionOwnerIdentities, withActiveTenant, withTenant, type ChatArtifact } from "@puffle/memory";
import { getConsoleChatLineage, getTrustedConsoleChatLineage } from "./console-store.ts";

/** Both restore paths use the chat's verified lineage, never model-supplied source ids. */
export async function listRestorableChatArtifacts(input: { orgId: string; environment: string; sessionId: string }): Promise<ChatArtifact[]> {
  const artifacts = await withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
    // Verify each server-owned reference independently so one unavailable
    // prior owner cannot hide current files or the other verified sources.
    const chat = await getConsoleChatLineage(input.orgId, input.sessionId)
      ?? await getTrustedConsoleChatLineage(input.orgId, input.sessionId);
    let sourceSessionIds = [input.sessionId];
    if (chat?.environment === input.environment && chat.priorSessionIds.length > 0) {
      const ids = [...chat.priorSessionIds, input.sessionId];
      const owners = await sessionOwnerIdentities(ids);
      const principal = (value: string | null) => value?.replace(/^clerk:/u, "");
      const current = owners.find(owner => owner.sessionId === input.sessionId);
      if (current?.principalId && current.tenantId === input.orgId) {
        const verified = new Set(owners.filter(owner => owner.tenantId === input.orgId && owner.principalId
          && principal(owner.principalId) === principal(current.principalId)).map(owner => owner.sessionId));
        sourceSessionIds = [input.sessionId, ...chat.priorSessionIds.filter(id => verified.has(id))];
      }
    }
    return listLatestChatArtifacts({ orgId: input.orgId, environment: input.environment, sourceSessionIds });
  }));
  if (artifacts === null) throw new Error("Delivered file workspace is unavailable");
  return artifacts;
}
