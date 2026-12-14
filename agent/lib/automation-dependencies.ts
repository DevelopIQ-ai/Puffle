import { automationConnectionIdentity, automationConnectionTargets, executorV2CredentialKey, getAutomationDefinitionRun, validateAutomationConnectionTargets, type AutomationConnectionTarget } from "@puffle/memory";
import { isDeepStrictEqual } from "node:util";
import { connectorTargetBinding, connectorOperationInput, connectorTargetVerificationInput, type ToolCallGuard } from "@puffle/executor";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { memberId, withOrgScope, type OrgCaller, type OrgScopedContext } from "./org.ts";
import type { ExecutorOperationRun } from "./executor.ts";
import { connectedServiceFailureDetails, connectedServiceFailureDetailsInLogs, expectedOwnerDependencyFailure } from "./automation-run-guard.ts";
import { openEmbeddedExecutor } from "./executor-v2.ts";
import { v2FixedOperationPreflight } from "./executor-v2-connections.ts";
import { approveEmbeddedCall, embeddedRuleDecision } from "./executor-v2-approvals.ts";
import { reviewedConnectorDeployment, withReviewedReadHint } from "./executor-v2-reviewed.ts";
export { automationGitHubTarget, githubTargetVerified, resolveAutomationGitHubTargets, verifyAutomationGitHubTarget, automationGitHubInstallation } from "./automation-github-targets.ts";

/** Reads may be tried again. Write uncertainty stays in its execution receipt. */
const noAnswerFailure = (effect: "read" | "write"): string | undefined => effect === "read" ? "temporarily_unavailable" : undefined;

export function operationDependencyFailure(operation: ExecutorOperationRun): string | undefined {
  if (operation.status === "not_started") return operation.dependencyFailureCode;
  if (operation.status === "runtime_failed") return noAnswerFailure(operation.effect);
  if (operation.replayed) return undefined;
  if (operation.run.status === "failed") {
    const code = operation.run.failure?.code;
    if (code === "outcome_unknown") return noAnswerFailure(operation.effect);
    // The invocation boundary owns write retries and their provider keys.
    if (operation.effect === "write" && (code === "temporarily_unavailable" || code === "rate_limited")) return undefined;
    return code === "request_rejected" || code === "conflict" ? undefined : code;
  }
  if (operation.run.status === "needs_approval") return "approval_pending";
  if (operation.run.status === "not_configured") return "definition_missing";
  if (operation.run.status === "completed") {
    const failures = operation.run.connectedServiceFailures ?? [];
    const embedded = connectedServiceFailureDetails(operation.run.result)
      ?? connectedServiceFailureDetailsInLogs(operation.run.logs);
    if (failures.some(failure => failure.outcome === "outcome_unknown") || embedded !== null) {
      return noAnswerFailure(operation.effect);
    }
    if (failures.length) return "operation_unavailable";
  }
  return undefined;
}

/** Whether a failed dependency is the owner's to clear: the same list the run lifecycle files by. */
export const dependencyNeedsOwner = (code: string | undefined): boolean => expectedOwnerDependencyFailure(code);

export async function pinnedAutomationConnection(ctx: OrgScopedContext, connection: string): Promise<string | null> {
  const principal = ctx.session.auth.current;
  if (!isAutomationPrincipal(principal)) return null;
  return withOrgScope(ctx, async caller => {
    const attributes = principal!.attributes!;
    const runId = attributes.runId;
    if (typeof runId !== "string") return null;
    const run = await getAutomationDefinitionRun(caller.orgId, runId);
    if (!run?.leaseToken || attributes.automationId !== run.automationId
      || attributes.automationLeaseProof !== automationLeaseProof(run.leaseToken)) return null;
    if (automationConnectionTargets(run.definition)?.some(target => target.connection === connection)) return null;
    return automationConnectionIdentity(caller.orgId, run.automationId, connection);
  });
}

type SelectedConnection = Awaited<ReturnType<typeof v2FixedOperationPreflight>>;
type TargetSelection = Pick<AutomationConnectionTarget, "connection" | "resource" | "locator"> & Pick<Partial<AutomationConnectionTarget>, "identity">;

export function automationConnectionTarget(targets: readonly AutomationConnectionTarget[] | undefined, connection: string,
  tool: string, input: unknown, readOnly: boolean, binding?: { accountId?: string | null; inputSchema?: unknown }): AutomationConnectionTarget | null {
  const connector = connection.split(".")[0]!;
  if (!targets?.some(target => target.connection.split(".")[0] === connector)) return null;
  const { operation, values } = connectorOperationInput(tool, input, binding);
  const target = values === null ? undefined : targets.find(target => target.connection === connection
    && connectorTargetBinding(connector, target.resource, target.locator).covers(operation, values, readOnly));
  if (!target) throw new Error("This operation cannot be proven to stay within the saved connection target. Nothing was sent.");
  return target;
}

/** Verification is a permitted read on the exact selected profile and deployment. */
async function readAutomationConnectionTarget(caller: OrgCaller, credentialKey: string,
  selected: SelectedConnection, target: TargetSelection): Promise<Record<string, string>> {
  const [connector, scope, ...parts] = target.connection.split(".");
  if (!connector || scope !== "org") throw new Error("Use the selected shared connection.");
  const binding = connectorTargetBinding(connector, target.resource, target.locator);
  const executor = await openEmbeddedExecutor(caller, credentialKey, undefined, approveEmbeddedCall(caller));
  if (executor === null) throw new Error("The saved connection target could not be verified. Nothing was sent.");
  try {
    const results: unknown[] = [];
    for (const read of binding.verification) {
      const lookup = await v2FixedOperationPreflight(caller, credentialKey, connector, "org", parts.join("."), read.tool, executor);
      const sameConnection = (context: { profileId?: string | null; profileRevision?: number; deployment?: string }) =>
        context.profileId === selected.profileId && context.profileRevision === selected.profileRevision && context.deployment === selected.deployment;
      if (!lookup.invocationEnabled || !lookup.tool?.readOnly || lookup.tool.destructive === true || !lookup.operation || !lookup.approvalContext
        || !sameConnection(lookup) || lookup.connectionIdentity !== selected.connectionIdentity || !lookup.deployment
        || !await reviewedConnectorDeployment(executor.executor, caller.orgId, connector, lookup.deployment)) {
        throw new Error("The current connection cannot verify its saved target. Nothing was sent.");
      }
      const permitted = async (context: Parameters<ToolCallGuard>[0]) => context.connector === connector && context.scope === "org"
        && context.tool === lookup.tool?.name && context.readOnly === true && context.destructive !== true && sameConnection(context)
        && await embeddedRuleDecision(caller.orgId, await withReviewedReadHint(executor.executor, caller.orgId, context), caller) === "allow";
      if (!await permitted(lookup.approvalContext)) throw new Error("Target verification needs permission for its existing Plugin read. Nothing was sent.");
      const inputSchema = lookup.tool.inputSchema;
      const operationInput = connectorTargetVerificationInput(read.tool, read.input, { accountId: lookup.accountId, inputSchema });
      let dispatched = false;
      const guard: ToolCallGuard = async (context, value, invoke) => {
        const { values } = connectorOperationInput(context.tool, value, { accountId: lookup.accountId, inputSchema });
        if (values === null || !read.accepts(values) || !await permitted(context)) throw new Error("Target verification changed before dispatch. Nothing was sent.");
        dispatched = true;
        return invoke(value);
      };
      const answer = await executor.executions.call(memberId(caller), { ...lookup.operation, input: operationInput }, undefined, lookup.approvalContext, guard);
      if (answer.status === "approval-required" || answer.status === "input-required") await executor.executions.discard(memberId(caller), answer.requestId);
      if (!dispatched || answer.status !== "completed" || !answer.execution.ok) throw new Error("The provider did not verify the saved target. Nothing was sent.");
      results.push(answer.execution.value);
    }
    const identity = binding.resolve(results);
    if (identity === null) throw new Error("The provider did not verify a complete target identity. Nothing was sent.");
    return identity;
  } finally { await executor.close(); }
}

export async function verifyAutomationConnectionTarget(caller: OrgCaller, credentialKey: string,
  selected: SelectedConnection, target: AutomationConnectionTarget): Promise<void> {
  if (!isDeepStrictEqual(target.identity, await readAutomationConnectionTarget(caller, credentialKey, selected, target))) {
    throw new Error("The provider did not verify the saved target identity on this connection. Nothing was sent.");
  }
}

/** Retaining a target does not need a live read of unrelated, unchanged connections. */
export async function resolveAutomationConnectionTargets(caller: OrgCaller, selections: TargetSelection[],
  existing: readonly AutomationConnectionTarget[] | undefined): Promise<AutomationConnectionTarget[]> {
  let key: string | undefined;
  const targets: AutomationConnectionTarget[] = [];
  for (const selection of selections) {
    if (!/^[a-z][a-z0-9_-]{0,63}\.org\.[A-Za-z0-9_-]{1,64}$/u.test(selection.connection)) throw new Error("Use the selected shared connection.");
    const retained = existing?.find(item => item.connection === selection.connection && item.resource === selection.resource
      && item.locator === selection.locator && isDeepStrictEqual(item.identity, selection.identity));
    if (retained) { targets.push({ ...retained, identity: { ...retained.identity } }); continue; }
    const connector = selection.connection.split(".")[0]!;
    const binding = connectorTargetBinding(connector, selection.resource, selection.locator);
    key ??= await executorV2CredentialKey(caller.orgId) ?? undefined;
    if (!key) throw new Error("Connection target verification is unavailable. Nothing was saved.");
    const read = binding.verification[0];
    if (!read) throw new Error("The connector cannot verify this target. Nothing was saved.");
    const selected = await v2FixedOperationPreflight(caller, key, connector, "org", selection.connection.split(".").slice(2).join("."), read.tool);
    const identity = await readAutomationConnectionTarget(caller, key, selected, selection);
    const prior = existing?.find(item => item.connection.split(".")[0] === connector && item.resource === selection.resource
      && connectorTargetBinding(connector, item.resource, item.locator).locator === binding.locator);
    if (selection.identity !== undefined && !isDeepStrictEqual(selection.identity, identity)
      || prior && !isDeepStrictEqual(prior.identity, identity)) throw new Error("The provider did not verify the selected target identity. Nothing was saved.");
    targets.push({ connection: selection.connection, resource: selection.resource, locator: binding.locator, identity });
  }
  return validateAutomationConnectionTargets(targets);
}
