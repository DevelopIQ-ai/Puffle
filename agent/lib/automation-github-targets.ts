/** Compatibility for saved GitHub definitions and the repository-only git tool. */
import { isDeepStrictEqual } from "node:util";
import { automationConnectionTargets, executorV2CredentialKey, getAutomationDefinitionRun, type AutomationGitHubTarget } from "@puffle/memory";
import { connectorTargetBinding } from "@puffle/executor";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { withOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";
import { executorAccessCaller } from "./executor-access.ts";
import { v2FixedOperationPreflight } from "./executor-v2-connections.ts";
import { automationConnectionTarget, resolveAutomationConnectionTargets, verifyAutomationConnectionTarget } from "./automation-dependencies.ts";

export function automationGitHubTarget(targets: readonly AutomationGitHubTarget[] | undefined, connection: string,
  tool: string, input: Record<string, unknown>, readOnly: boolean, binding?: { accountId?: string | null; inputSchema?: unknown }): AutomationGitHubTarget | null {
  try {
    const target = automationConnectionTarget(automationConnectionTargets({ githubTargets: targets ? [...targets] : undefined }), connection, tool, input, readOnly, binding);
    return target === null ? null : targets!.find(item => item.connection === target.connection && item.repository.toLowerCase() === target.locator.toLowerCase())!;
  } catch { throw new Error("This operation cannot be proven to stay within the saved GitHub target. Nothing was sent."); }
}

export function githubTargetVerified(target: AutomationGitHubTarget, result: unknown): boolean {
  return isDeepStrictEqual(connectorTargetBinding("github", "repository", target.repository).resolve([result]),
    { repositoryId: target.repositoryId, ownerId: target.ownerId });
}

export async function verifyAutomationGitHubTarget(caller: OrgCaller, credentialKey: string,
  selected: Parameters<typeof verifyAutomationConnectionTarget>[2], target: AutomationGitHubTarget): Promise<void> {
  await verifyAutomationConnectionTarget(caller, credentialKey, selected, automationConnectionTargets({ githubTargets: [target] })![0]!);
}

export async function resolveAutomationGitHubTargets(caller: OrgCaller,
  selections: Array<Pick<AutomationGitHubTarget, "connection" | "repository"> & Partial<AutomationGitHubTarget>>,
  existing: readonly AutomationGitHubTarget[] | undefined): Promise<AutomationGitHubTarget[]> {
  const targets = await resolveAutomationConnectionTargets(caller, selections.map(selection => ({ connection: selection.connection,
    resource: "repository", locator: selection.repository, ...(selection.repositoryId === undefined || selection.ownerId === undefined ? {}
      : { identity: { repositoryId: selection.repositoryId, ownerId: selection.ownerId } }) })),
  automationConnectionTargets({ githubTargets: existing ? [...existing] : undefined }));
  return targets.map((target, index) => {
    const selection = selections[index]!;
    if (selection.repositoryId !== undefined && selection.repositoryId !== target.identity.repositoryId
      || selection.ownerId !== undefined && selection.ownerId !== target.identity.ownerId) throw new Error("The selected GitHub identity was not verified.");
    return { connection: target.connection, repository: target.locator, repositoryId: target.identity.repositoryId!, ownerId: target.identity.ownerId! };
  });
}

/** Authenticated git must not become a way around a connector's saved target. */
export async function automationGitHubInstallation(ctx: OrgScopedContext, repository: string): Promise<string | undefined> {
  const principal = ctx.session.auth.current;
  if (!isAutomationPrincipal(principal)) return undefined;
  return withOrgScope(ctx, async () => {
    const caller = await executorAccessCaller(ctx);
    const attributes = principal!.attributes!;
    const active = async () => {
      const run = await getAutomationDefinitionRun(caller.orgId, String(attributes.runId));
      if (!run?.leaseToken || run.status !== "running" || run.automationId !== attributes.automationId
        || run.sessionId !== ctx.session.id || automationLeaseProof(run.leaseToken) !== attributes.automationLeaseProof) {
        throw new Error("The operation no longer owns its active run. Nothing was sent.");
      }
      return run;
    };
    const run = await active();
    const targets = automationConnectionTargets(run.definition)?.filter(target => target.connection.startsWith("github.") && target.resource === "repository");
    if (!targets?.length) return undefined;
    const target = targets.find(target => target.locator.toLowerCase() === repository.toLowerCase());
    const installationId = target && /^github\.org\.installation([0-9]+)$/u.exec(target.connection)?.[1];
    if (!target || !installationId) throw new Error("Authenticated git must use this agent's saved GitHub installation and repository. Nothing was sent.");
    const key = await executorV2CredentialKey(caller.orgId);
    if (!key) throw new Error("The GitHub repository could not be verified. Nothing was sent.");
    const selected = await v2FixedOperationPreflight(caller, key, "github", "org", `installation${installationId}`, "queries.search_repositories");
    await verifyAutomationConnectionTarget(caller, key, selected, target);
    await active();
    return installationId;
  });
}
