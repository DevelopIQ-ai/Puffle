/**
 * The embedded Executor (v2) for tenants switched to it in the control plane.
 *
 * There is no executor server: each run opens an Executor bound to the caller's own
 * tenant database and credential key, runs the program, and closes it. Connector code
 * runs on the connector runner Worker. The org always comes from the verified caller,
 * never from the program. Tenants without a v2 row stay on their v1 server.
 */
import {
  DEFAULT_CATALOG_CACHE_TTL_MS,
  cloudflareRunnerRuntime,
  openTenantExecutor,
  withTenantExecutorAdmission,
  type ExecuteOutcome,
  type TenantExecutor,
  type ToolCallContext,
  type ToolCallGuard
} from "@puffle/executor";
import { executorV2CredentialKey, getTenant, tenantConnectionTls } from "@puffle/memory";
import { memberId, type OrgCaller } from "./org.ts";
import { connectorRunnerConfig } from "./executor-runner-config.ts";
import { observeProviderCall } from "./connection-provider-health.ts";
import { sandboxFileExpansion } from "./run-sandbox-files.ts";
import { refuseRetiredGoogleCall, removeRetiredGoogleConnectors } from "./retired-google-connectors.ts";
import type { PluginStageObserver } from "./plugin-trace.ts";

export type EmbeddedExecutorAnswer =
  | { status: "completed"; result: unknown; logs: string[] }
  /** A called tool requires approval; puffle does not prompt through Executor. */
  | { status: "approval_required" }
  | { status: "failed"; message: string }
  | { status: "not_configured" };

/** The tenant's credential key when it is on the embedded Executor, otherwise null. */
export function embeddedExecutorKey(caller: OrgCaller): Promise<string | null> {
  return executorV2CredentialKey(caller.orgId);
}

/**
 * The one description of the connector runner every executor open uses, so
 * preflight, discovery and execution all run the same transport: the lazy
 * build flag applies to each of them, never only to execution. It delegates
 * to the shared resolver, which also rejects origins the transport cannot
 * use, so a misconfigured deployment fails here instead of inside a call.
 */
export function connectorRunnerOptions(env: NodeJS.ProcessEnv = process.env): { url: string; token: string; lazyBuilds: boolean } | null {
  return connectorRunnerConfig(env);
}

/** `PUFFLE_EXECUTOR_CATALOG_TTL_MS` overrides the one minute default; `0` turns the catalog cache off. */
export function catalogCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PUFFLE_EXECUTOR_CATALOG_TTL_MS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_CATALOG_CACHE_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CATALOG_CACHE_TTL_MS;
}

/** Whether this deployment can reach a correctly configured connector runner. */
export function embeddedExecutorConfigured(): boolean {
  return connectorRunnerConfig() !== null;
}

export function embeddedExecutorAnswer(outcome: ExecuteOutcome): EmbeddedExecutorAnswer {
  const { execution, unavailableApps } = outcome;
  if (execution.ok) {
    const logs = [
      ...(execution.logs ?? []),
      ...unavailableApps.map((app) => `connector ${app.name} is unavailable: ${app.reason}`),
    ];
    return { status: "completed", result: execution.value ?? null, logs };
  }
  if (outcome.approvalRequired) return { status: "approval_required" };
  return { status: "failed", message: `${execution.error.kind}: ${execution.error.message}` };
}

/**
 * Opens the caller's org on the embedded Executor.
 *
 * The caller owns the close: a run that parks keeps its executor open so
 * `executions.resume` can continue the paused program, and only lets go of it
 * once the run is terminal or declined.
 */
export async function openEmbeddedExecutor(
  caller: OrgCaller,
  credentialKey?: string,
  beforeToolCall?: (integration: string, phase?: "list" | "call") => Promise<void>,
  approveToolCall?: (context: ToolCallContext, executor?: TenantExecutor["executor"] | null) => Promise<boolean>,
  guardToolCall?: ToolCallGuard,
  observe?: PluginStageObserver,
  run?: { programTimeoutMs?: number }
): Promise<TenantExecutor | null> {
  const connectorRunner = connectorRunnerConfig();
  if (connectorRunner === null) return null;
  const key = credentialKey ?? (await embeddedExecutorKey(caller));
  if (key === null) return null;
  const tenant = await getTenant(caller.orgId);
  if (tenant === null) return null;
  // A call is approved only after the executor opened, so the rule can read the
  // definition the call is pinned to through it.
  let opened: TenantExecutor | null = null;
  opened = await openTenantExecutor({
    orgId: caller.orgId,
    subject: memberId(caller),
    savedConnectionsOnly: true,
    database: tenantConnectionTls(tenant.postgresUrl),
    credentialKey: key,
    runtime: cloudflareRunnerRuntime({ ...connectorRunner, ...(observe === undefined ? {} : { observe }) }),
    beforeToolCall: async (integration: string, phase?: "list" | "call") => {
      refuseRetiredGoogleCall(integration);
      await beforeToolCall?.(integration, phase);
    },
    ...(approveToolCall ? { approveToolCall: context => approveToolCall(context, opened?.executor ?? null) } : {}),
    ...(observe === undefined ? {} : { observeStage: observe }),
    catalogCacheTtlMs: catalogCacheTtlMs(),
    programTimeoutMs: run?.programTimeoutMs ?? fixedOperationTimeoutMs(),
    ...(guardToolCall ? { guardToolCall } : {}),
    // A sandbox file placeholder is refused when no guard supplies its text.
    expandProviderInput: sandboxFileExpansion(),
    observeProviderCall: target => observeProviderCall(caller, target),
  });
  await removeRetiredGoogleConnectors(caller.orgId, opened);
  return opened;
}

/**
 * Fixed operations and composed programs share the runner's 90-second bound.
 * Discovery and preparation must not exhaust a shorter program deadline before
 * a provider call that fits within that bound can finish.
 */
export function fixedOperationTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PUFFLE_EXECUTOR_FIXED_OPERATION_TIMEOUT_MS?.trim();
  const parsed = raw === undefined || raw === "" ? Number.NaN : Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 90_000;
}

/** Runs one model program for the caller's org on the embedded Executor. */
export async function executeOnEmbeddedExecutor(
  caller: OrgCaller,
  credentialKey: string,
  code: string
): Promise<EmbeddedExecutorAnswer> {
  const executor = await openEmbeddedExecutor(caller, credentialKey);
  if (executor === null) return { status: "not_configured" };
  try {
    return embeddedExecutorAnswer(await executor.execute(code));
  } finally {
    await executor.close();
  }
}

/** Covers remote GitHub mint and persistence, before any SDK operation opens. */
export async function withEmbeddedExecutorWriterAdmission<T>(caller:OrgCaller,work:()=>Promise<T>):Promise<T> {
  const tenant=await getTenant(caller.orgId);
  if(tenant===null) throw new Error("Embedded executor writer has no verified tenant.");
  return withTenantExecutorAdmission({orgId:caller.orgId,database:tenantConnectionTls(tenant.postgresUrl)},work);
}
