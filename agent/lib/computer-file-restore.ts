import type { SandboxSession } from "eve/sandbox";
import { query, withActiveTenant, withTenant } from "@puffle/memory";
import { chatArtifactStorageConfigured, downloadChatArtifact, type ChatArtifact } from "./chat-artifacts.ts";
import { consoleEnvironment } from "./console-store.ts";
import { listRestorableChatArtifacts } from "./restorable-chat-files.ts";
import type { SessionComputerIdentity } from "./sandbox-scope.ts";

/** At most this many files, and this many bytes in all, come back to a new computer. */
const RESTORED_FILES = 20;
const RESTORED_BYTES = 20 * 1024 * 1024;

export interface ComputerFileRestoreDependencies {
  isAgentSession(orgId: string, sessionId: string): Promise<boolean>;
  list(orgId: string, sessionId: string): Promise<ChatArtifact[]>;
  download(artifact: ChatArtifact): Promise<Uint8Array>;
}

const inTenant = <T>(orgId: string, work: () => Promise<T>) => withActiveTenant(orgId, tenant => withTenant(tenant, work));

const directDependencies: ComputerFileRestoreDependencies = {
  isAgentSession: async (orgId, sessionId) => ((await inTenant(orgId, () => query(
    "SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND session_id=$2 LIMIT 1", [orgId, sessionId]))) ?? []).length > 0,
  list: (orgId, sessionId) => listRestorableChatArtifacts({ orgId, environment: consoleEnvironment(), sessionId }),
  download: downloadChatArtifact
};

/**
 * An agent's computer is deleted when it sits idle, and with it any file a run
 * kept there, such as the baseline a price tracker compares against. Measured
 * on Preview: the 07:27 run lost its baseline overnight. The files the agent
 * delivered are kept with its chat, so when a new computer is made for the
 * agent, the newest copy of each delivered file is put back in /workspace
 * before any run uses it. Only the agent's own files, never over a file that
 * is already there, and bounded so a large history cannot hold up the start.
 */
export async function restoreDeliveredFiles(identity: Pick<SessionComputerIdentity, "orgId" | "sessionId">, session: Pick<SandboxSession, "resolvePath" | "readBinaryFile" | "writeBinaryFile">,
  dependencies: ComputerFileRestoreDependencies = directDependencies): Promise<string[]> {
  if (dependencies === directDependencies && !chatArtifactStorageConfigured()) return [];
  if (!await dependencies.isAgentSession(identity.orgId, identity.sessionId)) return [];
  const newest = new Map<string, ChatArtifact>();
  for (const artifact of [...await dependencies.list(identity.orgId, identity.sessionId)].reverse()) {
    if (!newest.has(artifact.filename) && /^[^/\\\\]+$/u.test(artifact.filename) && artifact.filename !== "." && artifact.filename !== "..") newest.set(artifact.filename, artifact);
  }
  const restored: string[] = [];
  let failed = 0;
  let bytes = 0;
  for (const artifact of newest.values()) {
    if (restored.length >= RESTORED_FILES) break;
    // A file too large for what is left is skipped; smaller ones still fit.
    if (bytes + artifact.bytes > RESTORED_BYTES) continue;
    const path = session.resolvePath(`/workspace/${artifact.filename}`);
    // Write only confirmed missing files. A failed read leaves this file
    // for a later start, without overwriting newer work or blocking others.
    try {
      if (await session.readBinaryFile({ path }) !== null) continue;
      const content = await dependencies.download(artifact);
      await session.writeBinaryFile({ path, content });
      restored.push(artifact.filename);
      bytes += artifact.bytes;
    } catch {
      failed += 1;
    }
  }
  // Keep the start marker absent so transient failures retry, but let every
  // independent file restore before reporting the incomplete batch.
  if (failed > 0) throw new Error(`${failed} delivered files could not be restored`);
  return restored;
}
