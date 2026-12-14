/**
 * Account connection and catalog operations on a workspace's embedded Executor
 * (v2). Where v1 writes catalog rows and OAuth state through generated programs
 * on a shared server, the v2 path calls the tenant-bound SDK surface directly:
 * one deployed app per integration slug under the puffle owner, one profile per
 * (app, subject) for a saved connection, and account connections completing
 * OAuth or credential submission under that profile.
 *
 * Credentials enter and read back only through the executor; this file sees
 * labels, connection ids and safe error tags. Connection names carry the same
 * ownership encoding as v1 (`member<digest>` private names, `account` shared
 * names) so inventory visibility rules stay identical.
 */
import { createHash, randomUUID } from "node:crypto";
import { observeProviderCall, providerHealth, resetProviderHealth, verifiedProviderAuthentication } from "./connection-provider-health.ts";
import { pluginStageObserver, tracePluginStep, type PluginStageObserver } from "./plugin-trace.ts";
import { sandboxFileExpansion } from "./run-sandbox-files.ts";
import { verifiedSkillProviderScope, type SkillProviderRegistrationScope } from "./skill-provider-scope.ts";
import { createV2ConnectionProfile } from "./executor-v2-profile.ts";
import { isDeepStrictEqual } from "node:util";
import type { QueryResult, QueryResultRow } from "pg";
import { memoryCoordinationPool, query } from "@puffle/memory";
import {
  accountOwnerForSubject,
  cloudflareRunnerRuntime,
  invalidateExecutorCatalog,
  codemodeToolPath,
  connectorTargetResources,
  connectorAppBySlug,
  connectorSource,
  deployConnector,
  isV2Tag,
  listConnectorApps,
  openTenantExecutor,
  removeProfileAndUnusedAccounts,
  subjectProfiles,
  authMethodName,
  v2TemplateForRegistration,
  PUFFLE_OWNER,
  type TenantExecutor,
  type ExecutorApp,
  type V2ConnectorTemplate,
  type ExecutorProfile,
  type V2TemplateAuth,
  type ExecutorTool,
} from "@puffle/executor";
import { executorV2CredentialKey, getTenant, tenantConnectionTls } from "@puffle/memory";
import { assertPublicHttpsUrl, keyedApiRequest, publicDocumentRequest } from "./mcp-client.ts";
import {
  canManageWorkspaceConfig,
  memberId,
  type OrgCaller,
} from "./org.ts";
import {readFreshMigrationProfile} from "./executor-v2-fresh-profile.ts";
import { migratedPolicyDecision, migratedProfileHealth, type MigratedPolicyProgram,type FreshMigratedPolicyProfile } from "./executor-migrated-policy.ts";
import { connectionMemberId, privateConnectionMember, privateConnectionName } from "./private-connections.ts";
import { connectorDisplayOrigin } from "./connector-display-url.ts";
import { executorConnectionIdentity, selectedAccountId } from "./executor-connection-identity.ts";
import { reviewedMcpSource, v2ConnectorTemplate } from "./executor-v2-reviewed.ts";
import { approveEmbeddedCall, embeddedDefaultRule, serverReadHintCounts, embeddedEffectiveRule, embeddedRetainedRule, embeddedRules, embeddedMigratedPolicy, type EmbeddedRule } from "./executor-v2-approvals.ts";
import {
  classifyConnectionError,
  connectionFailed,
  connectionFailure,
  ConnectionOperationError,
  ExecutorDelegationUnavailable,
} from "./connection-errors.ts";
import {
  executorOAuthState,
  forgetExecutorOAuthState,
  managedOAuthClientCredentials,
  pendingExecutorOAuthSignIn,
  rememberExecutorOAuthState,
  releaseExecutorOAuthCompletion,
} from "./executor-oauth.ts";
import { executorOAuthCallbackUrl } from "./executor-oauth-public.ts";
import { v2OAuthCallbackUrl } from "./executor-v2-oauth-callback.ts";
import { RETIRED_GOOGLE_MESSAGE, refuseRetiredGoogleCall, removeRetiredGoogleConnectors } from "./retired-google-connectors.ts";
export { resetRetiredGoogleRemovalForTests } from "./retired-google-connectors.ts";
import { v2OAuthCompletionFailureDiagnostic } from "./executor-v2-oauth-diagnostics.ts";
import { promoteWorkspaceOAuthApp, settleFailedWorkspaceOAuthApp, stageWorkspaceOAuthApp, workspaceOAuthApp } from "./workspace-oauth-apps.ts";
import { rememberExecutorConnectionOwner } from "./executor-connection-owner.ts";
import {
  retiredGoogleIntegration,
  officialRegistration,
  registrationArguments, SLACK_MCP_ENDPOINT } from "./official-registrations.ts";
import {
  abandonedConnectionRegistrations,
  claimConnectionStep,
  openConnectionRecovery,
  reconcileConnectionDefinition,
  settleConnectionStep,
} from "./connection-recovery-store.ts";
import { pendingExecutorKeyAttempt } from "./executor-key-attempt.ts";
import { connectionDocumentationProof } from "./connection-documentation.ts";
import { additiveOpenApiSourceUpdate } from "./connection-source-update.ts";
import { validateOpenApiUpdateDocument } from "./connection-spec-update.ts";
import type { RegistrationProgram } from "./connection-registration.ts";
import { catalogCacheTtlMs, connectorRunnerOptions, embeddedExecutorKey } from "./executor-v2.ts";
import { composioRegistration, composioTemplate, composioConnectorSource, composioApiKey, composioPublishedSchema, composioRuntimeUpgrade,
  composioUserId, startComposioLink, checkComposioAccount, removeComposioAccount, ComposioError } from "./composio.ts";
import type {
  ConnectionAudience,
  ConnectionRemoved,
  ConnectStart,
  ExecutorIntegration,
  ExecutorIntegrationToolsContract,
  ExecutorIntegrationToolsResult,
  ExecutorIntegrationTool,
  ExecutorInventory,
  ExecutorOAuthComplete,
  ExecutorRun,
  KeyField,
  KeySaved,
} from "./executor.ts";

/** Marks OAuth state rows written by the embedded executor path. */
const V2_OAUTH_BINDING = "executor-v2";

/** Safe labels for the OAuth app a provider asks this workspace to supply. */
const V2_OAUTH_APP_FIELDS: KeyField[] = [
  { name: "clientId", label: "client id" },
  { name: "clientSecret", label: "client secret", secret: true },
];

const CONNECTION_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export { reviewedMcpSource, v2ConnectorTemplate };

/** The tenant's embedded Executor for connection operations, or null for a v1 org. */
/**
 * The read-only flag the run classifier uses to decide whether a call is a read or a write.
 * A remote server's explicit hint counts (`serverReadHintCounts`), as does a reviewed remote
 * MCP registration's, so clear lookups can run and batch without a card.
 * Approval applies the same trust per call, to the exact deployment the call is pinned to
 * (`withReviewedReadHint`).
 */
export function runReadOnly(slug: string, tool: Pick<ExecutorTool, "readOnly" | "readOnlyVerified">,
  reviewedDefinition = false): boolean | null {
  const registration = officialRegistration(slug);
  return tool.readOnlyVerified === true || serverReadHintCounts(slug) || reviewedDefinition && registration?.kind === "mcp"
    && registration.transport === "remote" ? tool.readOnly ?? null : null;
}

async function reviewedMcpReadHints(executor: TenantExecutor, app: ExecutorApp): Promise<boolean> {
  if (app.activeDeployment === null || officialRegistration(app.slug)?.kind !== "mcp") return false;
  try {
    const source = await executor.executor.apps.source({ app: app.id as never, owner: PUFFLE_OWNER as never,
      deployment: app.activeDeployment as never });
    return await reviewedMcpSource(app.slug, source.files);
  } catch {
    return false;
  }
}

export async function openEmbeddedExecutor(caller: OrgCaller, knownCredentialKey?: string, observe?: PluginStageObserver): Promise<TenantExecutor | null> {
  const credentialKey = knownCredentialKey ?? await embeddedExecutorKey(caller);
  if (credentialKey === null) return null;
  // The same runner description as execution, so the lazy build flag covers
  // preflight and discovery too instead of shipping the bundle inline here.
  const connectorRunner = connectorRunnerOptions();
  if (connectorRunner === null) throw new ExecutorDelegationUnavailable("configuration");
  const tenant = await getTenant(caller.orgId);
  if (tenant === null) return null;
  const approve = approveEmbeddedCall(caller);
  let opened: TenantExecutor | null = null;
  opened = await openTenantExecutor({
    orgId: caller.orgId,
    subject: memberId(caller),
    savedConnectionsOnly: true,
    database: tenantConnectionTls(tenant.postgresUrl),
    credentialKey,
    runtime: cloudflareRunnerRuntime({ ...connectorRunner, ...(observe === undefined ? {} : { observe }) }),
    ...(observe === undefined ? {} : { observeStage: observe }),
    catalogCacheTtlMs: catalogCacheTtlMs(),
    beforeToolCall: async (integration: string) => refuseRetiredGoogleCall(integration),
    approveToolCall: context => approve(context, opened?.executor ?? null),
    // A sandbox file placeholder is refused when no guard supplies its text.
    expandProviderInput: sandboxFileExpansion(),
    observeProviderCall: target => observeProviderCall(caller, target),
    onOAuthDiagnostic: (diagnostic) => {
      console.warn("executor v2 OAuth protocol failed", { orgId: caller.orgId, ...diagnostic });
    },
  });
  await removeRetiredGoogleConnectors(caller.orgId, opened);
  return opened;
}

/** Resolve one fixed call with one Executor admission and one tenant connection scope. */
export async function v2FixedOperationPreflight(
  caller: OrgCaller,
  credentialKey: string,
  integration: string,
  owner: "org" | "user",
  connection: string,
  toolName: string,
  suppliedExecutor?: TenantExecutor,
  suppliedStages?: PluginStageObserver
): Promise<{ approvalContext?: import("@puffle/executor").ToolCallContext; operation?: Omit<Parameters<TenantExecutor["executions"]["call"]>[1], "input">; path: string | null; replayPaths?: string[]; connectionIdentity: string | null; accountId?: string | null; invocationEnabled: boolean; tool: ExecutorIntegrationTool | null; catalogUnavailable?: boolean; deployment?: string; profileId?: string; profileRevision?: number }> {
  if (suppliedExecutor) return loadV2FixedOperationPreflight(caller, credentialKey, integration, owner, connection, toolName, suppliedExecutor, suppliedStages);
  const key = JSON.stringify([caller.orgId, caller.principalType, memberId(caller), integration, owner, connection, toolName]);
  const existing = fixedOperationPreflights.get(key);
  if (existing !== undefined) return existing;
  const pending = loadV2FixedOperationPreflight(caller, credentialKey, integration, owner, connection, toolName);
  fixedOperationPreflights.set(key, pending);
  try { return await pending; }
  finally { if (fixedOperationPreflights.get(key) === pending) fixedOperationPreflights.delete(key); }
}

type FixedOperationPreflight = Awaited<ReturnType<typeof v2FixedOperationPreflight>>;
const fixedOperationPreflights = new Map<string, Promise<FixedOperationPreflight>>();

async function loadV2FixedOperationPreflight(
  caller: OrgCaller,
  credentialKey: string,
  integration: string,
  owner: "org" | "user",
  connection: string,
  toolName: string,
  suppliedExecutor?: TenantExecutor,
  suppliedStages?: PluginStageObserver
): Promise<FixedOperationPreflight> {
  if (owner === "user" && caller.principalType !== "user") {
    return { path: null, connectionIdentity: null, invocationEnabled: false, tool: null };
  }
  const scope = { orgId: caller.orgId, integration };
  const stages = suppliedStages ?? pluginStageObserver(scope);
  const executor = suppliedExecutor ?? await tracePluginStep("preflight_open", scope, () => openEmbeddedExecutor(caller, credentialKey, stages));
  if (executor === null) return { path: null, connectionIdentity: null, invocationEnabled: false, tool: null };
  try {
    const found = await tracePluginStep("preflight_app", scope, () => connectorAppBySlug(executor.executor, integration));
    if (found === undefined) return { path: null, connectionIdentity: null, invocationEnabled: false, tool: null };
    const app = await upgradeComposioRuntime(executor, found);
    const profile = await tracePluginStep("preflight_profile", scope, () => v2ProfileFor(executor, app, owner === "org" ? "org" : memberId(caller), connection));
    if (profile === null) return { path: null, connectionIdentity: null, invocationEnabled: false, tool: null };
    const migrated = await embeddedMigratedPolicy(caller.orgId);
    const health = migratedProfileHealth(migrated, {
      orgId: caller.orgId, connector: integration, profileName: profile.name, subject: profile.subject
    });
    const accountId = selectedAccountId(profile);
    const connectionIdentity = accountId === null ? null : executorConnectionIdentity(profile.id, accountId);
    const invocationEnabled = health === undefined && profile.enabled && profile.status === "ready";
    const path = `${integration}.profiles.${codemodeToolPath(profile.id)}.${codemodeToolPath(toolName)}`;
    // Account-free connectors used to run at `app.<tool>`. Results saved under that
    // path before the upgrade still answer a retried call, but are never re-run there.
    const replayPaths = v2AccountSlot(app) === null ? [`${integration}.${codemodeToolPath(toolName)}`] : [];
    if (!invocationEnabled) return { path, replayPaths, connectionIdentity, invocationEnabled, tool: null };
    let selected: ExecutorTool | undefined;
    try {
      selected = (await tracePluginStep("preflight_catalog", scope, () => {
        stages.attach();
        return v2ToolsList(executor, app, profile);
      })).find(item => item.name === toolName);
      // A read may run on a cached contract: dispatching it into a runner
      // outage is harmless. A write keeps the pre-cache guarantee that its
      // contract came from the live catalog in this very call.
      if (selected !== undefined && !(runReadOnly(app.slug, selected) === true && selected.annotations?.destructiveHint !== true)) {
        selected = (await tracePluginStep("preflight_catalog_live", scope, () => v2ToolsList(executor, app, profile, { live: true }))).find(item => item.name === toolName);
      }
    } catch {
      // Resolve the durable replay before requiring the live catalog to recover.
      return { path, replayPaths, connectionIdentity, invocationEnabled, tool: null, catalogUnavailable: true };
    }
    return {
      path, replayPaths, connectionIdentity, accountId, invocationEnabled,
      ...(selected === undefined || app.activeDeployment === null ? {} : { approvalContext: {
        connector: app.slug, service: app.name, scope: owner, accountLabel: profile.name, profileId: profile.id,
        tool: toolName, destructive: selected.annotations?.destructiveHint ?? null,
        readOnly: selected.readOnly ?? null, readOnlyVerified: selected.readOnlyVerified === true,
        supportsToolOnlyApproval: selected.supportsToolOnlyApproval === true,
        deployment: app.activeDeployment, profileRevision: profile.revision,
      } }),
      operation: { app: app.id as never, profile: profile.id as never, expectedProfileRevision: profile.revision,
        ...(app.activeDeployment === null ? {} : { deployment: app.activeDeployment as never }), tool: toolName as never },
      deployment: app.activeDeployment ?? undefined,
      profileId: profile.id,
      profileRevision: profile.revision,
      tool: selected === undefined ? null : {
        name: selected.name,
        description: typeof selected.description === "string" ? selected.description.slice(0, 120) : null,
        readOnly: runReadOnly(integration, selected, await reviewedMcpReadHints(executor, app)),
        destructive: selected.annotations?.destructiveHint ?? null,
        permissions: [],
        inputSchema: selected.inputSchema,
      }
    };
  } finally {
    if (!suppliedExecutor) await tracePluginStep("preflight_close", scope, () => executor.close());
  }
}

/** The profile subject one audience maps to: org for shared, the verified member for personal. */
function v2Subject(caller: OrgCaller, audience: ConnectionAudience): string | null {
  if (audience.shared) return "org";
  if (caller.principalType !== "user" || audience.member !== memberId(caller)) return null;
  return audience.member;
}

/** The encoded profile name an audience may use, matching v1's ownership rules. */
function v2ConnectionName(
  caller: OrgCaller,
  audience: ConnectionAudience,
  profiles: readonly ExecutorProfile[],
  requested: string | null
): string | null {
  const taken = new Set(profiles.map((profile) => profile.name ?? profile.id));
  if (requested !== null) {
    if (!CONNECTION_NAME_PATTERN.test(requested)) return null;
    if (!audience.shared) {
      const member = privateConnectionMember(requested);
      if (member === null || member !== connectionMemberId(memberId(caller))) return null;
    } else if (privateConnectionMember(requested) !== null) return null;
    return requested;
  }
  if (audience.shared) {
    for (let index = 0; ; index += 1) {
      const candidate = index === 0 ? "account" : `account-${index + 1}`;
      if (!taken.has(candidate)) return candidate;
    }
  }
  const base = privateConnectionName(memberId(caller));
  for (let index = 0; ; index += 1) {
    const candidate = index === 0 ? base : `${base}a${index + 1}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Fetches an OpenAPI document for a url spec; blob specs come back as-is. */
async function connectorDocument(template: Extract<V2ConnectorTemplate, { kind: "openapi" }>): Promise<unknown> {
  if (template.spec.kind === "blob") {
    try {
      return JSON.parse(template.spec.value);
    } catch {
      throw new ConnectionOperationError(connectionFailure("provider_configuration_invalid"));
    }
  }
  // The socket-level lookup refuses private answers and redirects are not
  // followed, so a url that rebinds or bounces cannot reach an internal host.
  const response = await publicDocumentRequest(template.spec.url, 16_000_000).catch(() => {
    throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
  });
  if (response.status < 200 || response.status >= 300) {
    throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
  }
  const body = response.body;
  if (/\.(?:yaml|yml)(?:$|\?)/iu.test(template.spec.url)) {
    const { parse } = await import("yaml");
    return parse(body);
  }
  try {
    return JSON.parse(body);
  } catch {
    const { parse } = await import("yaml");
    return parse(body);
  }
}

/** Deploys a connector template under the puffle owner, reusing the existing app. */
export async function deployV2Template(
  executor: TenantExecutor,
  template: V2ConnectorTemplate,
  options: { redeploy?: boolean } = {}
): Promise<ExecutorApp> {
  const existing = await connectorAppBySlug(executor.executor, template.slug);
  // Refresh only Puffle's own reviewed older declarations: Tavily's earlier
  // OAuth shape and Slack's retired MCP and platform-app definitions. A
  // replacement is safe only without a pending callback, and for Tavily only
  // without a selected account.
  const oldTavily = existing !== undefined && isPreviousTavilyOAuth(existing, template);
  const oldSlack = existing !== undefined && isPreviousSlackDefinition(existing, template);
  if (existing !== undefined && options.redeploy !== true && !oldTavily && !oldSlack) return upgradeComposioRuntime(executor, existing);
  if ((oldTavily || oldSlack) && options.redeploy !== true) {
    const profiles = await executor.executor.apps.profiles.list({ app: existing.id as never, owner: PUFFLE_OWNER as never });
    // Provider identity includes its OAuth definition. Never detach a saved
    // authorized account by changing the provider underneath its selection.
    const hasSelections = profiles.some(profile => Object.values(profile.accounts).some(value =>
      typeof value === "string" || (Array.isArray(value) && value.length > 0)));
    // A sign-in already issued has no saved account yet, but its callback is
    // bound to a pending connection on this app: redeploying would strand it.
    // A failed lookup cannot prove none is in flight, so it also keeps the
    // existing app rather than risking a stranded callback.
    const pendingSignIn = await pendingExecutorOAuthSignIn(executor.orgId, template.slug, V2_OAUTH_BINDING)
      .catch(() => true);
    if (pendingSignIn) return existing;
    if (hasSelections) {
      if (!oldSlack) return existing;
      // Slack no longer serves the MCP definition for Puffle's app, and the
      // platform-app Web API definition never completed a sign-in, so an
      // account saved on either is dead, and keeping the definition for its
      // sake would leave the person unable to reconnect at all. The SDK
      // refuses a selection whose account belongs to another provider, so the
      // dead accounts are detached first and the next sign-in connects a
      // fresh one. A detach that fails keeps the old definition for a retry.
      if (!await detachSelections(executor, existing, profiles)) return existing;
    }
  }
  const composio = composioRegistration(template.slug);
  const source = composio !== null ? await composioConnectorSource(composio) : await connectorSource(
    template,
    template.kind === "openapi" ? { document: await connectorDocument(template) } : {}
  );
  const deployed = await deployConnector(executor.executor, {
    name: template.slug,
    ...(existing === undefined ? {} : { app: existing.id }),
    files: source.files,
  });
  return deployed.app;
}

/** Replacing a definition must not detach any member's account or callback.
 * The metadata lookup spans owners inside this already verified tenant only;
 * no credential fields are read. Failed lookups cannot authorize a replacement. */
async function v2DefinitionHasConnections(executor: TenantExecutor, app: ExecutorApp): Promise<boolean> {
  if (await pendingExecutorOAuthSignIn(executor.orgId, app.slug, V2_OAUTH_BINDING)) return true;
  if (await pendingExecutorKeyAttempt(executor.orgId, app.slug)) return true;
  const profiles = await executor.executor.apps.profiles.list({ app: app.id as never, owner: PUFFLE_OWNER as never });
  if (profiles.some(profile => Object.values(profile.accounts).some(value =>
    typeof value === "string" || (Array.isArray(value) && value.length > 0)))) return true;
  return false;
}

/** Profile states that prove a registration never carried a usable connection:
 * set up but never credentialed, or already deleted. A pending profile with no
 * live sign-in or key form behind it is litter from a dead setup. */
const V2_REAPABLE_PROFILE_STATUSES: ReadonlySet<string> = new Set(["pending", "needs-setup", "failed", "removed"]);

/** Executor-side proof that an orphaned registration is unused: no member's
 * profile on the app selects an account or ever reached a usable state, and no
 * sign-in or key form is still in flight. The profile list spans every member
 * inside this already verified tenant, because apps.remove deletes them all;
 * only status and account-slot shape are read, never credential values. */
async function v2RegistrationUnused(executor: TenantExecutor, app: ExecutorApp): Promise<boolean> {
  if (await pendingExecutorOAuthSignIn(executor.orgId, app.slug, V2_OAUTH_BINDING)) return false;
  if (await pendingExecutorKeyAttempt(executor.orgId, app.slug)) return false;
  const profiles = await executor.executor.apps.profiles.list({ app: app.id as never, owner: PUFFLE_OWNER as never });
  return profiles.every(profile => V2_REAPABLE_PROFILE_STATUSES.has(profile.status)
    && Object.values(profile.accounts).every(value =>
      typeof value !== "string" && (!Array.isArray(value) || value.length === 0)));
}

/** Delete an orphaned registration only when nothing in the workspace can still
 * use it. The connector lock serializes with every connect/save path, and the
 * orphan predicate plus the tenant-wide safety check are rechecked under it so
 * a setup that won the lock first stops the reap. Any uncertainty keeps the
 * connector, and a failed delete leaves it listed rather than hidden. */
async function reapUnusedV2Registration(caller: OrgCaller, executor: TenantExecutor, app: ExecutorApp): Promise<boolean> {
  // A registration just found in use is kept without taking the lock again on
  // every read: the lock drops the workspace's cached tool lists each time.
  const key = JSON.stringify([executor.orgId, app.id]);
  const kept = keptRegistrations.get(key);
  if (kept !== undefined && Date.now() - kept < KEPT_REGISTRATION_RECHECK_MS) return false;
  try {
    return await withV2ConnectorLock(caller, app.slug, async () => {
      if (!(await abandonedConnectionRegistrations(executor.orgId)).includes(app.slug)) return false;
      if (!(await v2RegistrationUnused(executor, app))) {
        if (keptRegistrations.size >= KEPT_REGISTRATIONS_LIMIT) keptRegistrations.delete(keptRegistrations.keys().next().value!);
        keptRegistrations.set(key, Date.now());
        return false;
      }
      await executor.executor.apps.remove({ app: app.id as never });
      keptRegistrations.delete(key);
      return true;
    });
  } catch {
    return false;
  }
}

/** When each orphaned registration was last found still in use, so reads do not recheck it under the lock every time. */
const keptRegistrations = new Map<string, number>();
const KEPT_REGISTRATION_RECHECK_MS = 60_000;
const KEPT_REGISTRATIONS_LIMIT = 1_000;

/** Serialize setup and definition replacement across runtime instances. This
 * transaction holds only the lock; setup writes retain their own commits and
 * recovery evidence even if a later provider operation throws. */
/** Every connection or definition change runs under the connector lock, so the lock's release is where the tenant's cached tool lists are dropped. */
async function withV2ConnectorLock<T>(caller: OrgCaller, integration: string, work: () => Promise<T>): Promise<T> {
  invalidateExecutorCatalog(caller.orgId);
  try {
    return await withV2ConnectorLockUncached(caller, integration, work);
  } finally {
    invalidateExecutorCatalog(caller.orgId);
  }
}

async function withV2ConnectorLockUncached<T>(caller: OrgCaller, integration: string, work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    // Only acquisition races timers. A late client is immediately released;
    // provider work is never abandoned while its lock is released underneath it.
    const pendingClient = memoryCoordinationPool().connect();
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const client = await Promise.race([
      pendingClient.then(client => {
        if (expired) client.release();
        return client;
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(new ConnectionOperationError(connectionFailure("temporarily_unavailable")));
        }, Math.max(1, deadline - Date.now()));
      }),
    ]).catch(() => {
      throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
    }).finally(() => { clearTimeout(timer); });
    let discard = false;
    let started = false;
    const acquisitionQuery = async <Row extends QueryResultRow = QueryResultRow>(
      sql: string, parameters?: unknown[],
    ): Promise<QueryResult<Row>> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        discard = true;
        throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
      }
      let queryTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          client.query<Row>(sql, parameters),
          new Promise<never>((_, reject) => {
            queryTimer = setTimeout(() => {
              discard = true;
              reject(new ConnectionOperationError(connectionFailure("temporarily_unavailable")));
            }, remaining);
          }),
        ]);
        // A response can win the timer race after an event-loop delay. It must
        // still never authorize another statement or setup beyond the deadline.
        if (Date.now() >= deadline) {
          discard = true;
          throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
        }
        return result;
      } finally { clearTimeout(queryTimer); }
    };
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await acquisitionQuery("BEGIN");
      // The holder may perform slow provider work on other connections. The
      // acquisition deadline applies only until exclusion has been obtained.
      await acquisitionQuery("SET LOCAL idle_in_transaction_session_timeout = 0");
      await acquisitionQuery("SELECT set_config('statement_timeout', $1, true)", [`${remaining}ms`]);
      const lock = await acquisitionQuery<{ acquired: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
        [`executor-v2-definition:${caller.orgId}:${integration}`]);
      if (lock.rows[0]?.acquired) {
        await acquisitionQuery("SET LOCAL statement_timeout = 0");
        if (Date.now() >= deadline) {
          discard = true;
          throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
        }
        started = true;
        const result = await work();
        await client.query("COMMIT");
        return result;
      }
      await acquisitionQuery("ROLLBACK");
    } catch (cause) {
      // On acquisition timeout, destroy the connection rather than queue a
      // rollback behind its unanswered statement. Closing releases its lock;
      // late responses cannot start work or return this client to the pool.
      if (!discard) {
        await (started ? client.query("ROLLBACK") : acquisitionQuery("ROLLBACK"))
          .catch(() => { discard = true; });
      }
      if (!started) throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
      throw cause;
    } finally {
      client.release(discard);
    }
    // Waiting requests never occupy a client needed by another lock holder.
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))));
  }
  throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
}

/**
 * Clears every profile's selected accounts on an app whose provider is about
 * to be replaced, then removes the accounts nothing selects any more, so the
 * member's account list does not keep rows that can never be selected again.
 * False when a selection could not be cleared; a removal that fails only
 * leaves an unused row behind.
 */
async function detachSelections(executor: TenantExecutor, app: ExecutorApp, profiles: readonly ExecutorProfile[]): Promise<boolean> {
  const detached = new Map<string, { account: string; owner: string }>();
  for (const profile of profiles) {
    const selected = Object.values(profile.accounts).flatMap((value): string[] =>
      typeof value === "string" ? [value] : Array.isArray(value) ? [...value] : []);
    if (selected.length === 0) continue;
    try {
      await executor.executor.apps.profiles.update({
        app: app.id as never, profile: profile.id as never, expectedRevision: profile.revision, accounts: {},
      });
    } catch {
      return false;
    }
    const owner = accountOwnerForSubject(profile.subject);
    for (const account of selected) detached.set(`${owner}\0${account}`, { account, owner });
  }
  for (const { account, owner } of detached.values()) {
    await executor.executor.accounts.remove({ account: account as never, owner: owner as never }).catch(() => undefined);
  }
  return true;
}

/** The platform-app Web API definition #1643 deployed: Basic client
 * authentication and these public-only scopes. Every sign-in on it failed. */
const RETIRED_SLACK_WEB_API = {
  tokenEndpointAuthMethod: "client_secret_basic",
  scopes: ["channels:history", "channels:read", "search:read.public"],
} as const;

/** Puffle's two retired Slack declarations: the MCP one, which Slack refuses
 * for unlisted apps, and the exact platform-app Web API one. Only those
 * qualify for replacement; any other Slack definition, such as one a customer
 * registered on the same endpoints, is left alone with its accounts. */
export function isPreviousSlackDefinition(app: ExecutorApp, template: V2ConnectorTemplate): boolean {
  if (template.slug !== "slack" || template.kind !== "openapi"
    || app.owner !== PUFFLE_OWNER || app.slug !== "slack" || app.name !== "slack") return false;
  const requirements = Object.entries(app.requirements.accounts);
  if (requirements.length !== 1) return false;
  const definition = requirements[0]![1].definition;
  if (definition.name !== "Slack") return false;
  const reviewed = template.auth.find(auth => auth.kind === "oauth" && !("discover" in auth));
  return Object.values(definition.auth).some(method => {
    if (typeof method !== "object" || method === null) return false;
    const declared = method as Record<string, unknown>;
    if (declared.type !== "oauth2") return false;
    if (declared.discover === SLACK_MCP_ENDPOINT) return true;
    return reviewed?.kind === "oauth" && !("discover" in reviewed)
      && declared.authorizationUrl === reviewed.authorizationUrl && declared.tokenUrl === reviewed.tokenUrl
      && declared.tokenEndpointAuthMethod === RETIRED_SLACK_WEB_API.tokenEndpointAuthMethod
      && Array.isArray(declared.scopes)
      && isDeepStrictEqual([...declared.scopes].sort(), [...RETIRED_SLACK_WEB_API.scopes]);
  });
}

function isPreviousTavilyOAuth(app: ExecutorApp, template: V2ConnectorTemplate): boolean {
  if (template.slug !== "tavily" || template.kind !== "mcp"
    || template.endpoint !== "https://mcp.tavily.com/mcp"
    || app.owner !== PUFFLE_OWNER || app.slug !== "tavily" || app.name !== "tavily") return false;
  const reviewed = template.auth[0];
  if (template.auth.length !== 1 || reviewed?.kind !== "oauth" || !("discover" in reviewed)
    || reviewed.discover !== template.endpoint || reviewed.scopes?.length !== 1
    || reviewed.scopes[0] !== "offline_access") return false;
  const requirements = Object.entries(app.requirements.accounts);
  if (requirements.length !== 1 || requirements[0]?.[0] !== "service"
    || requirements[0][1].cardinality !== "many") return false;
  const definition = requirements[0][1].definition;
  if (definition.name !== "Tavily" || Object.keys(definition.auth).length !== 1) return false;
  const oauth = definition.auth.oauth;
  if (typeof oauth !== "object" || oauth === null) return false;
  const old = oauth as Record<string, unknown>;
  return old.type === "oauth2" && old.discover === template.endpoint
    && old.scopes === undefined
    && Object.keys(old).every(key => ["type", "discover", "response"].includes(key))
    && isDeepStrictEqual(old.response, {
      type: "object", properties: { access_token: { type: "string" } },
      required: ["access_token"], additionalProperties: true,
      $defs: {}, $schema: "https://json-schema.org/draft/2020-12/schema",
    });
}

interface V2AccountSlot {
  readonly requirement: string;
  readonly provider: string;
  readonly providerDefinition: { readonly name: string; readonly auth: Readonly<Record<string, unknown>> };
}

interface V2ProviderMethod {
  readonly method: string;
  readonly kind: "secrets" | "oauth";
  readonly label: string;
  readonly fields: readonly string[];
}

/** The auth methods a deployed app's provider declares, for connectors with no template. */
function v2ProviderMethods(slot: V2AccountSlot): V2ProviderMethod[] {
  const methods: V2ProviderMethod[] = [];
  for (const [method, declaration] of Object.entries(slot.providerDefinition.auth)) {
    if (typeof declaration !== "object" || declaration === null) continue;
    const record = declaration as Record<string, unknown>;
    if (record.type === "secrets") {
      const properties =
        typeof record.fields === "object" && record.fields !== null
          ? (record.fields as { properties?: Record<string, unknown> }).properties
          : undefined;
      methods.push({
        method,
        kind: "secrets",
        label: typeof record.label === "string" ? record.label : method,
        fields: Object.keys(properties ?? {}),
      });
    } else if (record.type === "oauth2") {
      methods.push({ method, kind: "oauth", label: method, fields: [] });
    }
  }
  return methods;
}

/** The app's single account slot; connectors declare exactly one here. */
/**
 * The profile's selected account when it belongs to the app's current
 * provider, so a sign-in refreshes it in place. A selection from another
 * provider, or an account that is gone, cannot be refreshed: the sign-in then
 * connects a fresh account. A replaced definition detaches its old
 * selections first (`detachSelections`), so this is the safety net.
 */
async function reconnectableSelection(
  executor: TenantExecutor, profile: ExecutorProfile, slot: V2AccountSlot, subject: string
): Promise<string | undefined> {
  const selected = selectedAccountId(profile);
  if (selected === null) return undefined;
  try {
    const account = await executor.executor.accounts.get({ account: selected as never, owner: accountOwnerForSubject(subject) as never });
    return account.provider === slot.provider ? selected : undefined;
  } catch {
    // An account that no longer exists cannot be refreshed; sign in afresh.
    return undefined;
  }
}

function v2AccountSlot(app: ExecutorApp): V2AccountSlot | null {
  const entries = Object.entries(app.requirements.accounts);
  const first = entries[0];
  if (first === undefined) return null;
  const [requirement, requirementDefinition] = first;
  return {
    requirement,
    provider: requirementDefinition.provider,
    providerDefinition: requirementDefinition.definition,
  };
}

/** The auth methods a v2 connector offers, in template order. */
function v2AuthMethods(template: V2ConnectorTemplate): readonly V2TemplateAuth[] {
  return template.auth;
}

/** Secure-card fields for one credential method, non-secret fields first. */
function v2CredentialFields(template: V2ConnectorTemplate, auth: V2TemplateAuth): KeyField[] {
  const leading: KeyField[] = (template.accountFields ?? []).map((field) => ({
    name: field.name,
    label: field.label,
    ...(field.options !== undefined ? { options: [...field.options] } : {}),
    ...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
  }));
  if (auth.kind === "apiKey") {
    return [...leading, { name: auth.field ?? "token", label: auth.label, secret: true }];
  }
  if (auth.kind === "environment") {
    return [
      ...leading,
      ...auth.fields.map((field) => ({ name: field.name, label: field.label, secret: true })),
    ];
  }
  if (auth.kind === "basic") {
    return [
      ...leading,
      { name: "username", label: auth.usernameLabel, secret: false },
      { name: "password", label: auth.passwordLabel, secret: true },
    ];
  }
  return leading;
}

/**
 * The auth-method key the deployed provider assigns a credential kind. MCP,
 * GraphQL and stdio providers name methods straight from the template's
 * declaration; OpenAPI providers come out of the vendored generator, which
 * names a sole credential binding "apiKey" whatever the template called it.
 */
const v2MethodFor = (template: V2ConnectorTemplate, auth: V2TemplateAuth): string =>
  template.kind === "openapi" && auth.kind === "apiKey" ? "apiKey" : authMethodName(auth);

interface V2OAuthClient {
  readonly clientId: string;
  readonly clientSecret?: string;
}

function routeHash(endpoint: string): string {
  return createHash("sha256").update(endpoint).digest("hex");
}

/**
 * Profile-create idempotency key. The SDK caps it at 128 chars and a personal
 * member subject plus a hashed connection name already exceeds that, so the
 * person-identifying tail is hashed while staying deterministic for retries.
 */
export const v2ProfileIdempotencyKey = (
  prefix: "connect" | "key" | "github",
  appId: string,
  subject: string,
  connectionName: string,
): string =>
  `puffle-${prefix}-${appId}-${createHash("sha256").update(`${subject}${connectionName}`).digest("hex").slice(0, 24)}`;

/** How long an idempotent attempt may reuse the connection row it created. */
const V2_CONNECTION_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

/** How long an unrecorded claim may sit before a retry takes the attempt over. */
const V2_CONNECTION_ATTEMPT_CLAIM_MS = 10 * 60 * 1000;

type V2AttemptClaim =
  | { state: "claim"; token: string }
  | { state: "ready"; connectionId: string }
  | { state: "in-flight" };

/**
 * Claims the attempt key before any Executor write. The row is inserted with a
 * NULL connection_id the moment a caller wins, so two concurrent submissions
 * of the same attempt cannot both create an Executor connection, and a retry
 * after a lost response sees the in-flight claim instead of duplicating it. A
 * claim abandoned longer than the claim TTL, or a completed attempt older than
 * the attempt TTL, is taken back by the conditional update. Each claim carries
 * a fresh token so a worker whose claim expired cannot overwrite the retry
 * that took the row over.
 */
async function claimV2AttemptConnection(orgId: string, attemptKey: string): Promise<V2AttemptClaim> {
  const token = randomUUID();
  const inserted = await query(
    `INSERT INTO executor_v2_connection_attempts (org_id, attempt_key, connection_id, claim)
      VALUES ($1,$2,NULL,$3)
      ON CONFLICT (org_id, attempt_key) DO NOTHING
      RETURNING org_id`,
    [orgId, attemptKey, token]
  );
  if (inserted.length > 0) return { state: "claim", token };
  const rows = await query<{ connection_id: string | null; created_at: Date }>(
    `SELECT connection_id, created_at FROM executor_v2_connection_attempts
      WHERE org_id=$1 AND attempt_key=$2`,
    [orgId, attemptKey]
  );
  const row = rows[0];
  if (row === undefined) return { state: "in-flight" };
  const age = Date.now() - row.created_at.getTime();
  if (row.connection_id !== null && age <= V2_CONNECTION_ATTEMPT_TTL_MS) {
    return { state: "ready", connectionId: row.connection_id };
  }
  if (row.connection_id === null && age <= V2_CONNECTION_ATTEMPT_CLAIM_MS) {
    return { state: "in-flight" };
  }
  const reclaimed = await query(
    `UPDATE executor_v2_connection_attempts SET connection_id=NULL, claim=$3, created_at=now()
      WHERE org_id=$1 AND attempt_key=$2
        AND connection_id IS NOT DISTINCT FROM $4
        AND created_at < $5
      RETURNING org_id`,
    [
      orgId,
      attemptKey,
      token,
      row.connection_id,
      new Date(row.created_at.getTime() + (row.connection_id === null
        ? V2_CONNECTION_ATTEMPT_CLAIM_MS
        : V2_CONNECTION_ATTEMPT_TTL_MS)),
    ]
  );
  return reclaimed.length > 0 ? { state: "claim", token } : { state: "in-flight" };
}

/** The connection a recorded attempt stored, waiting briefly for a winner to record. */
async function recordedV2AttemptConnection(orgId: string, attemptKey: string): Promise<string | null> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const rows = await query<{ connection_id: string | null }>(
      `SELECT connection_id FROM executor_v2_connection_attempts
        WHERE org_id=$1 AND attempt_key=$2`,
      [orgId, attemptKey]
    );
    if (typeof rows[0]?.connection_id === "string") return rows[0].connection_id;
  }
  return null;
}

/**
 * Records the created connection only while this caller still holds the claim.
 * A retry that took the row over during a slow create owns the token, so a
 * false result means the row (and whichever connection wins) belongs to
 * another submission.
 */
async function rememberV2AttemptConnection(
  orgId: string,
  attemptKey: string,
  connectionId: string,
  token: string
): Promise<boolean> {
  const rows = await query(
    `UPDATE executor_v2_connection_attempts SET connection_id=$3, created_at=now()
      WHERE org_id=$1 AND attempt_key=$2 AND claim=$4 AND connection_id IS NULL
      RETURNING org_id`,
    [orgId, attemptKey, connectionId, token]
  );
  return rows.length > 0;
}

/** The recorded connection reused for this attempt, or null when it cannot serve it. */
async function v2RecordedConnection(
  executor: TenantExecutor,
  owner: string,
  connectionId: string,
  target: { app: string; profile: string; requirement: string; provider: string; reconnectAccount?: string; reuseCompleted?: boolean }
): Promise<{ id: string; completed: { label: string | null } | null } | null> {
  try {
    const prior = await executor.executor.accountConnections.get({
      connection: connectionId as never,
      owner: owner as never,
    });
    // A connection minted for a replaced definition targets another provider;
    // reusing it would hand back an account the new definition cannot select.
    const sameTarget = prior.target !== null
      && prior.provider.id === target.provider
      && prior.target.app === target.app
      && prior.target.profile === target.profile
      && prior.target.requirement === target.requirement
      && (prior.reconnectAccount?.id ?? undefined) === target.reconnectAccount;
    if (sameTarget && prior.state.status === "pending") {
      return { id: prior.id, completed: null };
    }
    if (sameTarget && prior.state.status === "completed" && target.reuseCompleted !== false) {
      return { id: prior.id, completed: { label: prior.state.account.label ?? null } };
    }
  } catch {
    // A connection that cannot be re-read is treated as gone; create fresh.
  }
  return null;
}

/**
 * The account connection an idempotent connect attempt should write through.
 * `accountConnections.create` takes no idempotency key, so a retried write
 * after a lost response would create a second pending connection and submit a
 * duplicate account. The stored row is reused while it still targets the same
 * profile, and a completed one is reported instead of resubmitted.
 */
async function v2ConnectionForAttempt(
  executor: TenantExecutor,
  orgId: string,
  owner: string,
  attemptKey: string,
  target: { app: string; profile: string; requirement: string; provider: string; reconnectAccount?: string; reuseCompleted?: boolean }
): Promise<{ id: string; completed: { label: string | null } | null }> {
  for (let pass = 0; pass < 3; pass += 1) {
    let claim = await claimV2AttemptConnection(orgId, attemptKey);
    if (claim.state === "in-flight") {
      // A concurrent submission holds the claim and normally records the
      // connection within a moment; only a slower one earns a retryable failure.
      const connectionId = await recordedV2AttemptConnection(orgId, attemptKey);
      if (connectionId === null) {
        throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
      }
      claim = { state: "ready", connectionId };
    }
    if (claim.state === "ready") {
      const resolved = await v2RecordedConnection(executor, owner, claim.connectionId, target);
      if (resolved !== null) return resolved;
      // The recorded connection cannot serve this attempt; take the row back
      // while it still points at it so a retry does not reuse the dead id.
      const token = randomUUID();
      const rows = await query(
        `UPDATE executor_v2_connection_attempts SET connection_id=NULL, claim=$4, created_at=now()
          WHERE org_id=$1 AND attempt_key=$2 AND connection_id=$3
          RETURNING org_id`,
        [orgId, attemptKey, claim.connectionId, token]
      );
      if (rows.length === 0) continue;
      claim = { state: "claim", token };
    }
    const created = await executor.executor.accountConnections.create({
      owner: owner as never,
      target: {
        app: target.app as never,
        profile: target.profile as never,
        requirement: target.requirement as never,
      },
      ...(target.reconnectAccount === undefined ? {} : { account: target.reconnectAccount as never }),
    });
    if (await rememberV2AttemptConnection(orgId, attemptKey, created.id, claim.token)) {
      return { id: created.id, completed: null };
    }
    // The claim was lost mid-create: whichever submission records first owns
    // the row, and this caller reports through it so no duplicate is used.
    const connectionId = await recordedV2AttemptConnection(orgId, attemptKey);
    if (connectionId !== null) {
      const resolved = await v2RecordedConnection(executor, owner, connectionId, target);
      if (resolved !== null) return resolved;
    }
    throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
  }
  throw new ConnectionOperationError(connectionFailure("temporarily_unavailable"));
}

/**
 * Starts provider sign-in on the embedded executor. The connection row the
 * executor creates is the durable handle; the provider's `state` is hashed into
 * puffle's OAuth state table exactly as v1 rows are.
 */
async function beginV2OAuth(
  caller: OrgCaller,
  executor: TenantExecutor,
  input: {
    integration: string;
    app: ExecutorApp;
    slot: V2AccountSlot;
    profileId: string;
    subject: string;
    owner: "org" | "user";
    connectionName: string;
    /** The provider's oauth method name; "oauth" for generated connectors. */
    method?: string;
    reconnectAccount?: string;
    client?: V2OAuthClient;
    /** The reviewed definition of a registration that shares one workspace
     * app: `client`, when given, is staged as a candidate and settled on
     * completion, and Executor's per-member saved client is never used alone. */
    workspaceApp?: boolean;
    oauthCallbackOrigin?: string;
    route?: { route: "mcp" | "api"; endpoint: string };
    definitionHash?: string;
  }
): Promise<ConnectStart> {
  // Completion is bound to a verified Clerk member, not the Slack sender id.
  if (caller.principalType !== "user" || caller.clerkUserId === undefined) {
    return connectionFailed(connectionFailure("workspace_permission_denied"), "Provider sign-in requires a verified workspace member.");
  }
  const redirectUri = executorOAuthCallbackUrl(input.oauthCallbackOrigin);
  if (redirectUri === null) {
    return connectionFailed(connectionFailure("service_configuration_missing"));
  }
  const owner = accountOwnerForSubject(input.subject);
  // One pending connection per profile requirement: a retried sign-in start
  // after a lost response reuses it instead of orphaning another attempt.
  const connection = await v2ConnectionForAttempt(executor, caller.orgId, owner,
    `oauth:${input.profileId}:${input.slot.requirement}:${input.reconnectAccount ?? ""}`,
    {
      app: input.app.id,
      profile: input.profileId,
      requirement: input.slot.requirement,
      provider: input.slot.provider,
      ...(input.reconnectAccount === undefined ? {} : { reconnectAccount: input.reconnectAccount }),
      // Pending retries share the grant, but a saved account that needs
      // reauthorization must not reuse a previously completed exchange.
      reuseCompleted: input.reconnectAccount === undefined,
    });
  const setup = await executor.executor.accountConnections.oauthSetup({
    owner: owner as never,
    provider: input.slot.provider as never,
    method: (input.method ?? "oauth") as never,
    redirectUri: redirectUri as never,
  });
  // Where the workspace shares one app, Executor's per-member saved copy is
  // never used on its own: with no proven workspace app (none yet, or retired
  // after Slack rejected it) the member supplies one, instead of retrying a
  // rejected client they saved earlier.
  if (input.client === undefined
    && (setup.mode === "client-required" || (setup.mode === "saved" && input.workspaceApp === true))) {
    return {
      status: "needs_oauth_app",
      fields: V2_OAUTH_APP_FIELDS,
      ...(input.route === undefined ? {} : { attemptedRoute: input.route }),
      runtimeEndpointHash: input.route === undefined || input.route.endpoint === "" ? undefined : routeHash(input.route.endpoint),
      runtimeDefinitionHash: input.definitionHash,
    };
  }
  const started = await executor.executor.accountConnections.startOAuth({
    connection: connection.id as never,
    owner: owner as never,
    method: (input.method ?? "oauth") as never,
    label: input.connectionName,
    redirectUri: redirectUri as never,
    ...(input.client === undefined
      ? {}
      : {
          client: {
            clientId: input.client.clientId,
            ...(input.client.clientSecret === undefined
              ? {}
              : { clientSecret: input.client.clientSecret as never }),
          },
        }),
  });
  if (started.status === "completed") {
    await finalizeV2Connection(executor, input.app.id, input.profileId);
    const ready = await executor.executor.apps.profiles.get({ app: input.app.id as never, profile: input.profileId as never });
    if (!ready.enabled || ready.status !== "ready") return profileSetupFailure(ready, input.integration);
    return { status: "connected", account: started.account.label };
  }
  const authorizationUrl = started.authorizationUrl;
  const providerState = new URL(authorizationUrl).searchParams.get("state");
  if (providerState === null || providerState.length < 8) {
    return connectionFailed(connectionFailure("provider_configuration_invalid"));
  }
  // The issued callback origin rides along on the binding marker so completion
  // rebuilds the address the provider returned to, not the deployment default.
  await rememberExecutorOAuthState(
    caller.orgId,
    caller.clerkUserId,
    input.integration,
    providerState,
    connection.id,
    input.connectionName,
    input.owner,
    `${V2_OAUTH_BINDING}:${new URL(redirectUri).origin}`
  );
  if (input.workspaceApp === true && input.client?.clientSecret !== undefined) {
    await stageWorkspaceOAuthApp(caller.orgId, input.integration, providerState,
      { clientId: input.client.clientId, clientSecret: input.client.clientSecret }, memberId(caller));
  }
  return {
    status: "sign_in",
    url: authorizationUrl,
    connectionState: createHash("sha256").update(providerState).digest("hex"),
  };
}

/** Reconciles a profile after its connection completes so the tool surface refreshes. */
async function finalizeV2Connection(executor: TenantExecutor, app: string, profile: string): Promise<void> {
  try {
    await executor.executor.apps.profiles.reconcile({ app: app as never, profile: profile as never });
  } catch {
    // A failed reconcile is recorded on the profile itself; the saved account is already durable.
  }
  // Another request can own the SDK's reconciliation lease. Its reconcile call
  // returns the still-pending profile immediately. Wait for that same setup to
  // settle without rerunning provider writes or treating it as invalid config.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const current = await executor.executor.apps.profiles.get({ app: app as never, profile: profile as never });
    if (!current.enabled || current.status !== "pending") return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

/** Only the SDK-authored readiness category is exposed, never provider errors or credentials. */
function profileSetupFailure(profile: object, integration: string) {
  if ((profile as { status?: string }).status === "pending") return connectionFailed(connectionFailure("temporarily_unavailable"),
    "This account is still finishing setup. Retry shortly; do not enter credentials again.");
  if ((profile as { failure?: string | null }).failure === "accounts") return connectionFailed(connectionFailure("authentication_rejected"),
    integration === "langfuse"
      ? "The saved Langfuse account could not authorize. Check that the cloud region and both keys belong to the same project, then update this saved account in the secure form."
      : "The saved account could not authorize. Update this account in the secure form.");
  return connectionFailed(connectionFailure("provider_configuration_invalid"),
    "The credentials were saved, but the connector is not ready. Retry setup for this saved account; do not enter the keys again unless the provider rejects them.");
}

/** The profile one connection name resolves to for this subject. */
async function v2ProfileFor(
  executor: TenantExecutor,
  app: ExecutorApp,
  subject: string,
  name: string
): Promise<ExecutorProfile | null> {
  const profiles = await subjectProfiles(executor.executor, app.id, subject);
  const own = profiles.filter((profile) => profile.subject === subject);
  // Only an exact connection name may select a profile: guessing would let a
  // remove or run aimed at a missing name hit a real connection.
  const match = own.find((profile) => (profile.name ?? profile.id) === name);
  return match ?? null;
}


async function accountLabel(executor: TenantExecutor, profile: ExecutorProfile): Promise<string | null> {
  const account = selectedAccountId(profile);
  if (account === null) return null;
  try {
    const row = await executor.executor.accounts.get({
      account: account as never,
      owner: accountOwnerForSubject(profile.subject) as never,
    });
    return row.label ?? null;
  } catch {
    return null;
  }
}

/** A valid account can have no display label; existence decides readiness. */
async function selectedAccountExists(executor: TenantExecutor, profile: ExecutorProfile): Promise<boolean> {
  const account = selectedAccountId(profile);
  if (account === null) return false;
  try {
    await executor.executor.accounts.get({
      account: account as never,
      owner: accountOwnerForSubject(profile.subject) as never,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the profile's selected account verifies. AccountNotFound is a
 * definitive absence; any other read failure propagates so a transient read
 * can never be mistaken for a missing account.
 */
async function verifiedSelectedAccount(executor: TenantExecutor, profile: ExecutorProfile): Promise<boolean> {
  const account = selectedAccountId(profile);
  if (account === null) return false;
  try {
    await executor.executor.accounts.get({
      account: account as never,
      owner: accountOwnerForSubject(profile.subject) as never,
    });
    return true;
  } catch (cause) {
    if (isV2Tag(cause, "AccountNotFound")) return false;
    throw cause;
  }
}

/**
 * Starts the v2 connect flow for one service. The answer carries the same
 * shapes v1's adapter returns so the tool and console flows are unchanged.
 */
export async function startV2Connect(
  caller: OrgCaller,
  integration: string,
  options: {
    connectionName?: string;
    oauthCallbackOrigin?: string;
    authentication?: "api_key";
    langfuse?: string;
    githubInstallationId?: string;
  } = {},
  audience: ConnectionAudience = { shared: true }
): Promise<ConnectStart> {
  // Setup never opens a retired Google connector, even one awaiting removal.
  if (retiredGoogleIntegration(integration)) return connectionFailed(connectionFailure("request_rejected"), RETIRED_GOOGLE_MESSAGE);
  return withV2ConnectorLock(caller, integration, () => startV2ConnectLocked(caller, integration, options, audience));
}

const COMPOSIO_BINDING = "executor-v2-composio";
interface ComposioPending { connectionId: string; profileId: string; userId: string; accountId: string; url: string; previousAccountId?: string }
function composioPending(value: string): ComposioPending | null {
  try {
    const parsed = JSON.parse(value) as ComposioPending;
    if ([parsed.connectionId, parsed.profileId, parsed.userId, parsed.accountId].every(item =>
      typeof item === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(item)) && typeof parsed.url === "string") return parsed;
  } catch { /* Invalid state never selects an account. */ }
  return null;
}

async function startComposioConnect(caller: OrgCaller, integration: string,
  options: { connectionName?: string; oauthCallbackOrigin?: string }, audience: ConnectionAudience): Promise<ConnectStart> {
  const registration = composioRegistration(integration)!;
  const subject = v2Subject(caller, audience);
  if (subject === null || caller.principalType !== "user" || caller.clerkUserId === undefined
    || (audience.shared && !canManageWorkspaceConfig(caller))) return connectionFailed(connectionFailure("workspace_permission_denied"));
  try { composioApiKey(); }
  catch { return connectionFailed(connectionFailure("service_configuration_missing"), "Google sign-in is not configured for this deployment yet."); }
  const callback = executorOAuthCallbackUrl(options.oauthCallbackOrigin);
  if (callback === null) return connectionFailed(connectionFailure("service_configuration_missing"));
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  let stage = "connector";
  try {
    const app = await deployV2Template(executor, composioTemplate(registration));
    stage = "profile";
    const slot = v2AccountSlot(app);
    if (slot === null || slot.providerDefinition.auth.environment === undefined) return connectionFailed(connectionFailure("provider_configuration_invalid"));
    const profiles = (await subjectProfiles(executor.executor, app.id, subject)).filter(profile => profile.subject === subject);
    const name = v2ConnectionName(caller, audience, profiles, options.connectionName ?? null);
    if (name === null) return connectionFailed(connectionFailure("request_rejected"));
    const previous = profiles.find(profile => profile.name === name);
    if (options.connectionName === undefined && previous?.enabled && previous.status === "ready" && await selectedAccountExists(executor, previous)) {
      return { status: "connected", account: await accountLabel(executor, previous) };
    }
    const profile = previous ?? await createV2ConnectionProfile(executor.executor, {
      app: app.id as never, owner: app.owner as never, subject, name, accounts: {},
      idempotencyKey: v2ProfileIdempotencyKey("connect", app.id, subject, name),
    }, { caller, connector: integration });
    const pending = await query<{ executor_state: string; provider_state_hash: string }>(
      `SELECT executor_state, provider_state_hash FROM executor_oauth_connection_states
       WHERE org_id=$1 AND clerk_user_id=$2 AND integration=$3 AND connection_name=$4
         AND connection_owner=$5 AND binding_id=$6 AND expires_at > now() AND created_at > now() - interval '9 minutes'
       ORDER BY created_at DESC LIMIT 1`,
      [caller.orgId, caller.clerkUserId, integration, name, audience.shared ? "org" : "user", COMPOSIO_BINDING]);
    const retained = pending[0] === undefined ? null : composioPending(pending[0].executor_state);
    if (retained !== null && retained.profileId === profile.id) return { status: "sign_in", url: retained.url, connectionState: pending[0].provider_state_hash };
    const userId = composioUserId(caller.orgId, subject, name);
    const old = await query<{ remote_account_id: string }>(
      "SELECT remote_account_id FROM executor_composio_connections WHERE org_id=$1 AND integration=$2 AND profile_id=$3 AND subject=$4",
      [caller.orgId, integration, profile.id, subject]);
    const state = randomUUID();
    const destination = new URL(callback);
    destination.searchParams.set("state", state);
    stage = "managed-link";
    const link = await startComposioLink(registration, userId, destination.href);
    stage = "pending-account";
    const connection = await executor.executor.accountConnections.create({
      owner: accountOwnerForSubject(subject) as never,
      target: { app: app.id as never, profile: profile.id as never, requirement: slot.requirement },
      ...(previous === undefined || selectedAccountId(previous) === null ? {} : { account: selectedAccountId(previous)! as never }),
    });
    await query(`DELETE FROM executor_oauth_connection_states
      WHERE org_id=$1 AND clerk_user_id=$2 AND integration=$3 AND connection_name=$4 AND connection_owner=$5 AND binding_id=$6`,
      [caller.orgId, caller.clerkUserId, integration, name, audience.shared ? "org" : "user", COMPOSIO_BINDING]);
    await rememberExecutorOAuthState(caller.orgId, caller.clerkUserId, integration, state,
      JSON.stringify({ connectionId: connection.id, profileId: profile.id, userId, accountId: link.accountId, url: link.url,
        ...(old[0] === undefined ? {} : { previousAccountId: old[0].remote_account_id }) } satisfies ComposioPending),
      name, audience.shared ? "org" : "user", COMPOSIO_BINDING);
    return { status: "sign_in", url: link.url, connectionState: createHash("sha256").update(state).digest("hex") };
  } catch (cause) {
    console.warn("managed Google connection failed", { stage,
      category: cause instanceof ComposioError ? "composio" : "executor",
      ...(cause instanceof ComposioError ? { status: cause.status } : {}) });
    if (cause instanceof ComposioError) return connectionFailed(connectionFailure(
      cause.status === 401 || cause.status === 403 ? "service_configuration_missing"
      : cause.status === 400 || cause.status === 422 ? "provider_configuration_invalid"
      : cause.status === 429 ? "rate_limited" : "temporarily_unavailable"));
    throw cause;
  } finally { await executor.close(); }
}

/** Browser parameters are hints. The hashed attempt and provider read prove the exact account. */
export async function finishV2ComposioConnect(caller: OrgCaller, input: {
  state: string | null; error: string | null; composioStatus?: string | null; connectedAccountId?: string | null;
}): Promise<ExecutorOAuthComplete> {
  if (caller.principalType !== "user" || caller.clerkUserId === undefined) return { status: "invalid_state" };
  const pending = await executorOAuthState(caller.orgId, caller.clerkUserId, input.state);
  if (pending?.bindingId !== COMPOSIO_BINDING) return { status: "invalid_state" };
  return withV2ConnectorLock(caller, pending.integration, async () => {
    const claimed = await executorOAuthState(caller.orgId, caller.clerkUserId!, input.state, true);
    if (claimed?.bindingId !== COMPOSIO_BINDING) return { status: "invalid_state" };
    const saved = composioPending(claimed.executorState);
    const registration = composioRegistration(claimed.integration);
    const subject = claimed.connectionOwner === "org" ? "org" : memberId(caller);
    let executor: TenantExecutor | null = null;
    try {
      if (saved === null || registration === null || saved.userId !== composioUserId(caller.orgId, subject, claimed.connectionName)
        || (subject === "org" && !canManageWorkspaceConfig(caller))) return { status: "invalid_state" };
      executor = await openEmbeddedExecutor(caller);
      if (executor === null) return connectionFailed(connectionFailure("executor_unavailable"));
      const app = await connectorAppBySlug(executor.executor, claimed.integration);
      const profile = app === undefined ? null : await v2ProfileFor(executor, app, subject, claimed.connectionName);
      if (app === undefined || profile?.id !== saved.profileId) return { status: "invalid_state" };
      const owner = accountOwnerForSubject(subject);
      const connection = await executor.executor.accountConnections.get({ connection: saved.connectionId as never, owner: owner as never });
      if (connection.target?.app !== app.id || connection.target.profile !== profile.id) return { status: "invalid_state" };
      if (input.error !== null || input.composioStatus !== "success") {
        if (connection.state.status === "completed") return { status: "invalid_state" };
        await removeComposioAccount(registration, saved.userId, saved.accountId);
        await executor.executor.accountConnections.cancel({ connection: saved.connectionId as never, owner: owner as never });
        await forgetExecutorOAuthState(caller.orgId, caller.clerkUserId!, input.state);
        return connectionFailed(connectionFailure("authorization_incomplete"));
      }
      // A missing account hint is not evidence; a conflicting one is refused.
      if (input.connectedAccountId != null && input.connectedAccountId !== saved.accountId) return { status: "invalid_state" };
      const label = await checkComposioAccount(registration, saved.userId, saved.accountId);
      if (connection.state.status !== "completed") {
        await executor.executor.accountConnections.submit({ connection: saved.connectionId as never, owner: owner as never,
          method: "environment" as never, label,
          fields: { apiKey: composioApiKey(), userId: saved.userId, connectedAccountId: saved.accountId } as never });
      }
      if (saved.previousAccountId !== undefined && saved.previousAccountId !== saved.accountId) {
        await removeComposioAccount(registration, saved.userId, saved.previousAccountId);
      }
      await query(`INSERT INTO executor_composio_connections (org_id,integration,profile_id,subject,remote_user_id,remote_account_id)
        VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id,integration,profile_id) DO UPDATE SET
          subject=EXCLUDED.subject, remote_user_id=EXCLUDED.remote_user_id, remote_account_id=EXCLUDED.remote_account_id`,
        [caller.orgId, claimed.integration, profile.id, subject, saved.userId, saved.accountId]);
      await finalizeV2Connection(executor, app.id, profile.id);
      const ready = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
      if (!ready.enabled || ready.status !== "ready" || !await verifiedSelectedAccount(executor, ready)) return profileSetupFailure(ready, claimed.integration);
      await rememberExecutorConnectionOwner(caller.orgId, { integration: claimed.integration,
        owner: claimed.connectionOwner, name: claimed.connectionName, clerkUserId: caller.clerkUserId! }, { saved: true });
      await forgetExecutorOAuthState(caller.orgId, caller.clerkUserId!, input.state);
      return { status: "connected", integration: claimed.integration, account: label,
        scope: claimed.connectionOwner === "org" ? "workspace" as const : "personal" as const,
        accountId: `${claimed.connectionOwner}.${claimed.connectionName}` };
    } catch (cause) {
      if (cause instanceof ComposioError) return connectionFailed(connectionFailure(cause.status === 403 ? "authentication_rejected" : "temporarily_unavailable"));
      throw cause;
    } finally {
      try { await executor?.close(); }
      finally { await releaseExecutorOAuthCompletion(caller.orgId, caller.clerkUserId!, input.state); }
    }
  });
}

async function startV2ConnectLocked(
  caller: OrgCaller,
  integration: string,
  options: {
    connectionName?: string;
    oauthCallbackOrigin?: string;
    authentication?: "api_key";
    langfuse?: string;
    githubInstallationId?: string;
  } = {},
  audience: ConnectionAudience = { shared: true }
): Promise<ConnectStart> {
  if (composioRegistration(integration) !== null) return startComposioConnect(caller, integration, options, audience);
  if (audience.shared && officialRegistration(integration)?.privateContent) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "this service connects only as a personal account, because it returns content only that person may read."
    );
  }
  const subject = v2Subject(caller, audience);
  if (subject === null) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "a personal connection needs its verified workspace member."
    );
  }
  const template = v2ConnectorTemplate(integration, { langfuse: options.langfuse });
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    // An official slug installs the reviewed template; a custom connector is
    // already deployed by registerV2Definition and connects from its declared
    // provider.
    const app =
      template === null
        ? await connectorAppBySlug(executor.executor, integration)
        : await deployV2Template(executor, template);
    if (app === undefined) return { status: "unsupported" };
    const slot = v2AccountSlot(app);
    if (slot === null && template !== null && template.auth.length > 0) {
      // A reviewed authenticated service cannot become account-free just
      // because its deployed provider lost the account requirement. In
      // particular, an OAuth app must never report connected before consent.
      return connectionFailed(
        connectionFailure("provider_configuration_invalid"),
        "this service's saved definition is missing its authentication method."
      );
    }
    const profiles = await subjectProfiles(executor.executor, app.id, subject);
    const own = profiles.filter((profile) => profile.subject === subject);
    const connectionName = v2ConnectionName(caller, audience, own, options.connectionName ?? null);
    if (connectionName === null) {
      return connectionFailed(connectionFailure("request_rejected"), "that connection is not valid.");
    }
    const existing = own.find((profile) => profile.name === connectionName);
    if (options.connectionName === undefined && existing !== undefined && existing.enabled && existing.status === "ready"
      && (slot === null || await selectedAccountExists(executor, existing))) {
      return {
        status: "connected",
        account: slot === null ? null : await accountLabel(executor, existing),
      };
    }
    if (slot === null) {
      // Account-free connector: the named profile is the connection row
      // inventory and fixed operations select, so deploy creates it here.
      const profile =
        existing ??
        ((await createV2ConnectionProfile(executor.executor, {
          app: app.id as never,
          owner: app.owner as never,
          subject,
          name: connectionName,
          accounts: {},
          idempotencyKey: v2ProfileIdempotencyKey("connect", app.id, subject, connectionName),
        },{caller,connector:app.slug})) as ExecutorProfile);
      await finalizeV2Connection(executor, app.id, profile.id);
      const ready = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
      if (!ready.enabled || ready.status !== "ready") {
        return profileSetupFailure(ready, integration);
      }
      await rememberExecutorConnectionOwner(caller.orgId, {
        integration,
        owner: audience.shared ? "org" : "user",
        name: connectionName,
        clerkUserId: caller.clerkUserId ?? "",
      }, { saved: true }).catch(() => {
        console.error("executor connection owner could not be recorded", {
          orgId: caller.orgId,
          integration,
        });
      });
      return { status: "connected", account: null };
    }
    const choice = v2ConnectChoice(template, slot, options.authentication === "api_key");
    if (choice === null) return { status: "unsupported" };
    const route =
      template === null
        ? undefined
        : template.kind === "openapi"
          ? {
              route: "api" as const,
              endpoint: template.baseUrl ?? (template.spec.kind === "url" ? template.spec.url : ""),
            }
          : {
              route: "mcp" as const,
              endpoint: template.kind === "stdio" ? template.command : template.endpoint,
            };
    if (choice.kind === "credentials") {
      return {
        status: "needs_key",
        fields: choice.fields,
        method: choice.method,
        name: template?.name ?? slot.providerDefinition.name,
        ...(route === undefined
          ? {}
          : {
              attemptedRoute: route,
              runtimeEndpointHash: route.endpoint === "" ? undefined : routeHash(route.endpoint),
            }),
      };
    }
    const profile =
      existing ??
      ((await createV2ConnectionProfile(executor.executor, {
        app: app.id as never,
        owner: app.owner as never,
        subject,
        name: connectionName,
        accounts: {},
        idempotencyKey: v2ProfileIdempotencyKey("connect", app.id, subject, connectionName),
      },{caller,connector:app.slug})) as ExecutorProfile);
    const managed = platformManagedClient(
      integration,
      executorOAuthCallbackUrl(options.oauthCallbackOrigin),
      slot,
      choice.method,
      template
    );
    const workspaceApp = managed === null && usesWorkspaceApp(integration, slot, choice.method, template);
    const shared = workspaceApp ? await workspaceOAuthApp(caller.orgId, integration) : null;
    const definitionHash = createHash("sha256")
      .update(JSON.stringify(template?.slug ?? [app.id, app.activeDeployment]))
      .digest("hex");
    const attempt = { ...(route === undefined ? {} : {
      attemptedRoute: route,
      runtimeEndpointHash: route.endpoint === "" ? undefined : routeHash(route.endpoint),
    }), runtimeDefinitionHash: definitionHash };
    try {
      const started = await beginV2OAuth(caller, executor, {
        integration,
        app,
        slot,
        subject,
        owner: audience.shared ? "org" : "user",
        connectionName,
        profileId: profile.id,
        method: choice.method,
        reconnectAccount: existing === undefined ? undefined : await reconnectableSelection(executor, existing, slot, subject),
        client: managed ?? shared ?? undefined,
        workspaceApp,
        oauthCallbackOrigin: options.oauthCallbackOrigin,
        ...(route === undefined ? {} : { route }),
        definitionHash,
      });
      return started.status === "failed" ? { ...started, ...attempt } : started;
    } catch (cause) {
      return { ...connectionFailed(classifyConnectionError(cause, { phase: "write", origin: "executor" })), ...attempt };
    }
  } finally {
    await executor.close();
  }
}

type V2ConnectChoice =
  | { readonly kind: "credentials"; readonly method: string; readonly fields: KeyField[] }
  | { readonly kind: "oauth"; readonly method: string };

/**
 * The auth a connect start offers: the reviewed template's methods when one
 * exists, otherwise the methods the deployed provider itself declares. Both
 * still intersect with the app slot so a stale template cannot offer what the
 * deployment dropped.
 */
function v2ConnectChoice(
  template: V2ConnectorTemplate | null,
  slot: V2AccountSlot,
  preferKey: boolean
): V2ConnectChoice | null {
  if (template === null) {
    const declared = v2ProviderMethods(slot);
    const oauth = declared.find((entry) => entry.kind === "oauth");
    const credentials = declared.find((entry) => entry.kind === "secrets");
    if (preferKey && credentials === undefined) return null;
    const chosen = preferKey ? credentials : oauth ?? credentials;
    if (chosen === undefined) return null;
    if (chosen.kind === "oauth") return { kind: "oauth", method: chosen.method };
    return {
      kind: "credentials",
      method: chosen.method,
      fields: chosen.fields.map((name) => ({ name, label: name, secret: true })),
    };
  }
  const methods = v2AuthMethods(template).filter(
    (auth) => v2MethodFor(template, auth) in slot.providerDefinition.auth
  );
  const oauth = methods.find((auth) => auth.kind === "oauth");
  const credentials = methods.find((auth) => auth.kind !== "oauth");
  if (preferKey && credentials === undefined || methods.length === 0) {
    return v2ConnectChoice(null, slot, preferKey);
  }
  const chosen = preferKey ? credentials : oauth ?? credentials;
  if (chosen === undefined) return null;
  if (chosen.kind === "oauth") return { kind: "oauth", method: v2MethodFor(template, chosen) };
  return { kind: "credentials", method: v2MethodFor(template, chosen), fields: v2CredentialFields(template, chosen) };
}

/** Platform app credentials only reach the reviewed provider definition and
 * an operator-registered callback. A custom deployment may reuse a catalog slug. */
function platformManagedClient(
  integration: string,
  callbackUrl: string | null,
  slot: V2AccountSlot,
  method: string,
  template: V2ConnectorTemplate | null
): V2OAuthClient | null {
  const official = officialRegistration(integration);
  const managedClient = official?.auth.kind === "oauth2" ? official.auth.managedClient : undefined;
  const credentials = managedClient === undefined ? null : managedOAuthClientCredentials(managedClient, callbackUrl);
  if (credentials === null || !reviewedOAuthDeclaration(slot, method, template)) return null;
  return { clientId: credentials.clientId, clientSecret: credentials.clientSecret };
}

/** One member's app serves the whole workspace only for a registration that
 * shares one and only on its reviewed provider definition, so the shared
 * secret can reach no token endpoint other than the one it was proven
 * against. Any other definition keeps Executor's per-member saved client. */
function usesWorkspaceApp(integration: string, slot: V2AccountSlot, method: string, template: V2ConnectorTemplate | null): boolean {
  const official = officialRegistration(integration);
  return official?.auth.kind === "oauth2" && official.auth.workspaceClient === true
    && reviewedOAuthDeclaration(slot, method, template);
}

/** The deployed OAuth method is exactly the reviewed template's. */
function reviewedOAuthDeclaration(slot: V2AccountSlot, method: string, template: V2ConnectorTemplate | null): boolean {
  if (template === null) return false;
  const reviewed = template.auth.find(auth => auth.kind === "oauth" && v2MethodFor(template, auth) === method);
  const declared = slot.providerDefinition.auth[method];
  if (reviewed?.kind !== "oauth" || typeof declared !== "object" || declared === null) return false;
  const actual = declared as Record<string, unknown>;
  const expected = "discover" in reviewed
    ? { discover: reviewed.discover }
    : { authorizationUrl: reviewed.authorizationUrl, tokenUrl: reviewed.tokenUrl };
  return actual.type === "oauth2"
    && Object.keys(actual).every(key => ["type", "response", "scopes", "tokenEndpointAuthMethod", ...Object.keys(expected)].includes(key))
    && Object.entries(expected).every(([key, value]) => actual[key] === value)
    && actual.tokenEndpointAuthMethod === reviewed.tokenEndpointAuthMethod
    && Array.isArray(actual.scopes)
    && isDeepStrictEqual([...actual.scopes].sort(), [...(reviewed.scopes ?? [])].sort());
}

/**
 * Finishes the provider's redirect for an embedded-executor connection. The
 * hashed state row proves the person, the connection id carries the executor's
 * pending attempt, and the completed account lands on the named profile.
 */
export async function finishV2OAuthConnect(
  caller: OrgCaller,
  input: { state: string | null; code: string | null; error: string | null; issuer?: string | null }
): Promise<ExecutorOAuthComplete> {
  if (caller.principalType !== "user" || caller.clerkUserId === undefined) return { status: "invalid_state" };
  const pending = await executorOAuthState(caller.orgId, caller.clerkUserId, input.state);
  if (pending === null || retiredGoogleIntegration(pending.integration)) return { status: "invalid_state" };
  return withV2ConnectorLock(caller, pending.integration, () => finishV2OAuthConnectLocked(caller, input));
}

async function finishV2OAuthConnectLocked(
  caller: OrgCaller,
  input: { state: string | null; code: string | null; error: string | null; issuer?: string | null }
): Promise<ExecutorOAuthComplete> {
  if (caller.principalType !== "user" || caller.clerkUserId === undefined) {
    return { status: "invalid_state" };
  }
  const pending = await executorOAuthState(caller.orgId, caller.clerkUserId, input.state);
  // Rows written before the binding marker carried an origin are plain
  // "executor-v2"; newer rows carry the issued origin as "executor-v2:<origin>".
  const binding = pending?.bindingId;
  if (
    pending === null ||
    binding === undefined ||
    (binding !== V2_OAUTH_BINDING && !binding.startsWith(`${V2_OAUTH_BINDING}:`))
  ) {
    return { status: "invalid_state" };
  }
  const callbackOrigin = binding === V2_OAUTH_BINDING ? undefined : binding.slice(V2_OAUTH_BINDING.length + 1);
  const accountOwner =
    pending.connectionOwner === "org" ? PUFFLE_OWNER : accountOwnerForSubject(memberId(caller));
  const completing = input.error === null && Boolean(input.code);
  if (completing && !(await executorOAuthState(caller.orgId, caller.clerkUserId, input.state, true))) {
    return { status: "invalid_state" };
  }
  try {
    const executor = await openEmbeddedExecutor(caller);
    if (executor === null) {
      return connectionFailed(connectionFailure("service_configuration_missing"));
    }
    try {
      if (!completing) {
        await executor.executor.accountConnections
          .cancel({ connection: pending.executorState as never, owner: accountOwner as never })
          .catch(() => undefined);
        await forgetExecutorOAuthState(caller.orgId, caller.clerkUserId, input.state);
        return connectionFailed(connectionFailure("authorization_incomplete"));
      }
      const callbackUrl = v2OAuthCallbackUrl(input, callbackOrigin);
      if (callbackUrl === null) {
        return connectionFailed(connectionFailure("service_configuration_missing"));
      }
      const account = await executor.executor.accountConnections.completeOAuth({
        connection: pending.executorState as never,
        callbackUrl: callbackUrl as never,
        owner: accountOwner as never,
      }).catch(async cause => {
        const diagnostic = v2OAuthCompletionFailureDiagnostic(cause);
        console.warn("executor v2 OAuth completion failed", {
          orgId: caller.orgId,
          integration: pending.integration,
          ...diagnostic
        });
        await settleFailedWorkspaceOAuthApp(caller.orgId, pending.integration, input.state!,
          diagnostic.reason === "invalid_client").catch(() => undefined);
        throw cause;
      });
      const connection = await executor.executor.accountConnections.get({
        connection: pending.executorState as never,
        owner: accountOwner as never,
      });
      if (connection.target !== null) {
        await finalizeV2Connection(executor, connection.target.app, connection.target.profile);
        let ready: ExecutorProfile | null;
        try {
          ready = await executor.executor.apps.profiles.get({
            app: connection.target.app as never, profile: connection.target.profile as never,
          });
        } catch (cause) {
          if (!isV2Tag(cause, "AppNotFound", "ProfileNotFound")) {
            // A failed read-back does not consume the callback: the state row
            // stays, so retrying this link re-verifies the saved account.
            return connectionFailed(classifyConnectionError(cause, { phase: "read" }),
              "Your sign-in completed, but the saved account could not be confirmed. Try the sign-in link again.");
          }
          ready = null;
        }
        let usable = false;
        if (ready !== null && ready.enabled && ready.status === "ready") {
          try {
            usable = await verifiedSelectedAccount(executor, ready);
          } catch (cause) {
            return connectionFailed(classifyConnectionError(cause, { phase: "read" }),
              "Your sign-in completed, but the saved account could not be confirmed. Try the sign-in link again.");
          }
        }
        if (!usable) {
          // Authorization is durable, but tool access has not become usable.
          // Consume the callback instead of inviting another code exchange.
          await forgetExecutorOAuthState(caller.orgId, caller.clerkUserId, input.state);
          return ready === null
            ? connectionFailed(connectionFailure("provider_configuration_invalid"))
            : profileSetupFailure(ready, pending.integration);
        }
        await resetProviderHealth(caller, pending.integration, `${connection.target.profile}:${account.id}`);
      }
      // The exchange succeeded, so the client it used is proven: a staged
      // workspace app becomes the one every member signs in through.
      await promoteWorkspaceOAuthApp(caller.orgId, pending.integration, input.state!).catch(() => {
        console.error("workspace OAuth app could not be recorded", { orgId: caller.orgId, integration: pending.integration });
      });
      await rememberExecutorConnectionOwner(caller.orgId, {
        integration: pending.integration,
        owner: pending.connectionOwner,
        name: pending.connectionName,
        clerkUserId: caller.clerkUserId,
      }, { saved: true }).catch(() => {
        console.error("executor connection owner could not be recorded", {
          orgId: caller.orgId,
          integration: pending.integration,
        });
      });
      await forgetExecutorOAuthState(caller.orgId, caller.clerkUserId, input.state);
      return {
        status: "connected",
        integration: pending.integration,
        account: account.label ?? null,
        scope: pending.connectionOwner === "org" ? "workspace" as const : "personal" as const,
        accountId: `${pending.connectionOwner}.${pending.connectionName}`,
      };
    } finally {
      await executor.close();
    }
  } finally {
    if (completing) {
      await releaseExecutorOAuthCompletion(caller.orgId, caller.clerkUserId, input.state).catch(() => {
        console.error("OAuth completion lock could not be released", { orgId: caller.orgId });
      });
    }
  }
}

/**
 * Saves a manually registered OAuth app and immediately starts sign-in with it.
 * The executor persists the client on completion, so the next connect finds a
 * saved client without puffle holding a copy.
 */
export async function saveV2OAuthApp(
  caller: OrgCaller,
  integration: string,
  credentials: { clientId: string; clientSecret: string },
  options: { oauthCallbackOrigin?: string; connectionName?: string } = {},
  audience: ConnectionAudience = { shared: true }
): Promise<ConnectStart> {
  // Setup never opens a retired Google connector, even one awaiting removal.
  if (retiredGoogleIntegration(integration)) return connectionFailed(connectionFailure("request_rejected"), RETIRED_GOOGLE_MESSAGE);
  return withV2ConnectorLock(caller, integration, () => saveV2OAuthAppLocked(caller, integration, credentials, options, audience));
}

async function saveV2OAuthAppLocked(
  caller: OrgCaller,
  integration: string,
  credentials: { clientId: string; clientSecret: string },
  options: { oauthCallbackOrigin?: string; connectionName?: string } = {},
  audience: ConnectionAudience = { shared: true }
): Promise<ConnectStart> {
  if (caller.principalType !== "user" || caller.clerkUserId === undefined) {
    return connectionFailed(connectionFailure("workspace_permission_denied"));
  }
  if (audience.shared && officialRegistration(integration)?.privateContent) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "this service connects only as a personal account, because it returns content only that person may read."
    );
  }
  const subject = v2Subject(caller, audience);
  if (subject === null) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "a personal connection needs its verified workspace member."
    );
  }
  const template = v2ConnectorTemplate(integration);
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    const app =
      template === null
        ? await connectorAppBySlug(executor.executor, integration)
        : await deployV2Template(executor, template);
    if (app === undefined) {
      return connectionFailed(connectionFailure("request_rejected"), "that service does not take an OAuth app here.");
    }
    const slot = v2AccountSlot(app);
    if (slot === null) {
      return connectionFailed(connectionFailure("request_rejected"), "that service does not take an OAuth app here.");
    }
    const oauth = v2ProviderMethods(slot).find((method) => method.kind === "oauth");
    if (oauth === undefined) {
      return connectionFailed(connectionFailure("request_rejected"), "that service does not take an OAuth app here.");
    }
    const profiles = await subjectProfiles(executor.executor, app.id, subject);
    const own = profiles.filter((profile) => profile.subject === subject);
    const connectionName = v2ConnectionName(caller, audience, own, options.connectionName ?? null);
    if (connectionName === null) {
      return connectionFailed(connectionFailure("request_rejected"), "that connection is not valid.");
    }
    const existing = own.find((profile) => profile.name === connectionName);
    const profile =
      existing ??
      ((await createV2ConnectionProfile(executor.executor, {
        app: app.id as never,
        owner: app.owner as never,
        subject,
        name: connectionName,
        accounts: {},
        idempotencyKey: v2ProfileIdempotencyKey("connect", app.id, subject, connectionName),
      },{caller,connector:app.slug})) as ExecutorProfile);
    return await beginV2OAuth(caller, executor, {
      integration,
      app,
      slot,
      subject,
      owner: audience.shared ? "org" : "user",
      connectionName,
      profileId: profile.id,
      method: oauth.method,
      reconnectAccount: existing === undefined ? undefined : selectedAccountId(existing) ?? undefined,
      client: credentials,
      workspaceApp: usesWorkspaceApp(integration, slot, oauth.method, template),
      oauthCallbackOrigin: options.oauthCallbackOrigin,
    });
  } finally {
    await executor.close();
  }
}

export async function v2KeyAttemptOutcome(
  caller: OrgCaller,
  attemptId: string,
  connectionOwner: "org" | "user",
  connectionIdentity: string
): Promise<{ status: "connected"; account: string | null } | { status: "retry" | "uncertain" }> {
  const [profile, account, extra] = connectionIdentity.split(":");
  if (!profile || !account || extra !== undefined) return { status: "uncertain" };
  const rows = await query<{ connection_id: string | null }>(
    "SELECT connection_id FROM executor_v2_connection_attempts WHERE org_id=$1 AND attempt_key=$2",
    [caller.orgId, `key:puffle-key-${attemptId}`]
  );
  if (rows.length === 0) return { status: "retry" };
  if (rows[0].connection_id === null) return { status: "uncertain" };
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "uncertain" };
  try {
    const connection = await executor.executor.accountConnections.get({ connection: rows[0].connection_id as never,
      owner: accountOwnerForSubject(connectionOwner === "org" ? "org" : memberId(caller)) as never });
    if (connection.target?.profile !== profile || connection.reconnectAccount?.id !== account) return { status: "uncertain" };
    if (connection.state.status !== "completed") return { status: "retry" };
    if (connection.state.account.id !== account) return { status: "uncertain" };
    const current = await executor.executor.apps.profiles.get({ app: connection.target.app as never, profile: profile as never });
    const selection = current.accounts[connection.target.requirement];
    const selected = typeof selection === "string" ? [selection] : selection ?? [];
    if (current.status === "removed" || current.status === "removing" || selected.length !== 1 || selected[0] !== account) {
      return { status: "uncertain" };
    }
    return { status: "connected", account: connection.state.account.label ?? null };
  } catch (cause) {
    if (isV2Tag(cause, "ProfileNotFound", "AccountNotFound", "AccountConnectionNotFound")) return { status: "uncertain" };
    throw cause;
  } finally { await executor.close(); }
}

/**
 * Saves a typed credential into the embedded executor. The value moves from the
 * console's POST into `accountConnections.submit` and nowhere else; the answer
 * is only the provider-facing account label.
 */
export async function saveV2Key(
  caller: OrgCaller,
  integration: string,
  values: Record<string, string>,
  audience: ConnectionAudience,
  options: {
    connectionName?: string;
    connectionIdentity?: string;
    replaceExisting?: boolean;
    idempotencyKey?: string;
    /** The provider auth method the offered form was built for, echoed back by the caller. */
    method?: string;
    langfuse?: string;
    onPrepared?: () => Promise<void>;
  } = {}
): Promise<KeySaved> {
  // Setup never opens a retired Google connector, even one awaiting removal.
  if (retiredGoogleIntegration(integration)) return connectionFailed(connectionFailure("request_rejected"), RETIRED_GOOGLE_MESSAGE);
  return withV2ConnectorLock(caller, integration, () => saveV2KeyLocked(caller, integration, values, audience, options));
}

async function saveV2KeyLocked(
  caller: OrgCaller,
  integration: string,
  values: Record<string, string>,
  audience: ConnectionAudience,
  options: {
    connectionName?: string;
    connectionIdentity?: string;
    replaceExisting?: boolean;
    idempotencyKey?: string;
    /** The provider auth method the offered form was built for, echoed back by the caller. */
    method?: string;
    langfuse?: string;
    onPrepared?: () => Promise<void>;
  } = {}
): Promise<KeySaved> {
  if (composioRegistration(integration) !== null) {
    return connectionFailed(connectionFailure("request_rejected"), "Connect this Google account through sign-in.");
  }
  const subject = v2Subject(caller, audience);
  if (subject === null) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "a personal connection needs its verified workspace member."
    );
  }
  const template = v2ConnectorTemplate(integration, { langfuse: options.langfuse });
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    const app =
      template === null
        ? await connectorAppBySlug(executor.executor, integration)
        : await deployV2Template(executor, template);
    if (app === undefined) {
      return connectionFailed(connectionFailure("request_rejected"), "that service is not in this workspace.");
    }
    const slot = v2AccountSlot(app);
    if (slot === null) {
      return connectionFailed(connectionFailure("request_rejected"), "that service does not take a key.");
    }
    const profiles = await subjectProfiles(executor.executor, app.id, subject);
    const own = profiles.filter((profile) => profile.subject === subject);
    const connectionName = v2ConnectionName(caller, audience, own, options.connectionName ?? null);
    if (connectionName === null) {
      return connectionFailed(connectionFailure("request_rejected"), "that connection is not valid.");
    }
    const existing = own.find((profile) => profile.name === connectionName);
    const selection = existing?.accounts[slot.requirement];
    const selected = typeof selection === "string" ? [selection] : selection ?? [];
    const reconnectAccount = options.replaceExisting === true || options.connectionIdentity !== undefined
      ? selected.length === 1 ? selected[0] : undefined : undefined;
    if ((options.replaceExisting === true || options.connectionIdentity !== undefined)
      && (existing === undefined || reconnectAccount === undefined
        || options.connectionIdentity !== undefined && options.connectionIdentity !== `${existing.id}:${reconnectAccount}`)) {
      return connectionFailed(connectionFailure("request_rejected"), "The selected account changed or is no longer saved. Read the saved accounts and select the original account before reconnecting.");
    }
    const profile =
      existing ??
      ((await createV2ConnectionProfile(executor.executor, {
        app: app.id as never,
        owner: app.owner as never,
        subject,
        name: connectionName,
        accounts: {},
        idempotencyKey: v2ProfileIdempotencyKey("key", app.id, subject, connectionName),
      },{caller,connector:app.slug})) as ExecutorProfile);
    const fields = Object.fromEntries(
      Object.entries(values).filter(([, value]) => value.trim().length > 0)
    );
    let method: string;
    let payload: Record<string, string>;
    if (template === null || !v2AuthMethods(template).some(auth => auth.kind !== "oauth"
      && v2MethodFor(template, auth) in slot.providerDefinition.auth
      && (options.method === undefined || v2MethodFor(template, auth) === options.method))) {
      // A custom or alternate connector's credential form is the secrets method its
      // provider declares; field names come from its JSON schema. Without an
      // echoed method the first secrets entry is the one the connect form was
      // built from.
      const secrets = v2ProviderMethods(slot).filter((entry) => entry.kind === "secrets");
      const declared =
        options.method === undefined
          ? secrets[0]
          : secrets.find((entry) => entry.method === options.method);
      if (declared === undefined || declared.fields.length === 0) {
        return connectionFailed(connectionFailure("request_rejected"), "that service does not take a key.");
      }
      method = declared.method;
      const wanted = new Set(declared.fields);
      if (
        Object.keys(fields).some((name) => !wanted.has(name)) ||
        declared.fields.some((name) => typeof fields[name] !== "string")
      ) {
        return connectionFailed(connectionFailure("request_rejected"), "that is not what this service asks for.");
      }
      payload = Object.fromEntries(declared.fields.map((name) => [name, fields[name]]));
    } else {
      const credentials = v2AuthMethods(template).find(
        (auth) =>
          auth.kind !== "oauth" &&
          v2MethodFor(template, auth) in slot.providerDefinition.auth &&
          (options.method === undefined || v2MethodFor(template, auth) === options.method)
      );
      if (credentials === undefined) {
        return connectionFailed(connectionFailure("request_rejected"), "that service does not take a key.");
      }
      method = v2MethodFor(template, credentials);
      const accountFields = new Set((template.accountFields ?? []).map((field) => field.name));
      for (const field of template.accountFields ?? []) {
        if (typeof fields[field.name] !== "string") {
          return connectionFailed(connectionFailure("request_rejected"), "that is not what this service asks for.");
        }
      }
      const secretEntries = Object.entries(fields).filter(([name]) => !accountFields.has(name));
      if (secretEntries.length === 0) {
        return connectionFailed(connectionFailure("request_rejected"), "that is not what this service asks for.");
      }
      // The generated provider declares every account field (region and the
      // like) inside each credential method's fields, so submit carries both.
      const nonSecrets = Object.fromEntries(
        [...accountFields].map((name) => [name, fields[name] ?? ""])
      );
      payload = {
        ...(credentials.kind === "apiKey"
          ? { [credentials.field ?? "token"]: secretEntries[0]?.[1] ?? "" }
          : credentials.kind === "basic"
            ? { username: fields.username ?? "", password: fields.password ?? "" }
            : credentials.kind === "environment"
              ? Object.fromEntries(credentials.fields.map((field) => [field.name, fields[field.name] ?? ""]))
              : fields),
        ...nonSecrets,
      };
    }
    if (Object.values(payload).some((value) => typeof value !== "string" || value.length === 0)) {
      return connectionFailed(connectionFailure("request_rejected"), "that is not what this service asks for.");
    }
    if (reconnectAccount !== undefined) {
      const account = await executor.executor.accounts.get({ account: reconnectAccount as never,
        owner: accountOwnerForSubject(subject) as never });
      if (account.provider !== slot.provider || account.method !== method) {
        return connectionFailed(connectionFailure("request_rejected"), "The selected account does not match this credential form. Keep its original authentication method and account.");
      }
    }
    await options.onPrepared?.();
    if (reconnectAccount !== undefined) {
      const current = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
      const currentSelection = current.accounts[slot.requirement];
      const currentAccounts = typeof currentSelection === "string" ? [currentSelection] : currentSelection ?? [];
      if (current.status === "removed" || current.status === "removing"
        || currentAccounts.length !== 1 || currentAccounts[0] !== reconnectAccount) {
        return connectionFailed(connectionFailure("request_rejected"), "The selected account changed before saving. Its credentials and account selection were not changed.");
      }
    }
    const owner = accountOwnerForSubject(subject);
    // `accountConnections.create` has no idempotency key, so the attempt's
    // durable map supplies it: a retried save reuses the pending connection
    // rather than submitting a duplicate account.
    let connection = options.idempotencyKey === undefined
      ? { id: (await executor.executor.accountConnections.create({
          owner: owner as never,
          target: { app: app.id as never, profile: profile.id as never, requirement: slot.requirement },
          ...(reconnectAccount === undefined ? {} : { account: reconnectAccount as never }),
        })).id, completed: null }
      : await v2ConnectionForAttempt(executor, caller.orgId, owner, `key:${options.idempotencyKey}`,
          { app: app.id, profile: profile.id, requirement: slot.requirement, provider: slot.provider, reconnectAccount });
    if (connection.completed !== null) {
      // A replayed attempt is a success only when its account works. When the
      // provider rejected the earlier key, this retry carries a new key: submit
      // it to the same account instead of reporting the rejected one connected.
      const current = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
      if (current.enabled && current.status === "ready" && await verifiedSelectedAccount(executor, current)) {
        return { status: "connected", account: connection.completed.label };
      }
      if ((current as { failure?: string | null }).failure !== "accounts") return profileSetupFailure(current, integration);
      const rejected = selectedAccountId(current);
      connection = await v2ConnectionForAttempt(executor, caller.orgId, owner, `key:${options.idempotencyKey}`, {
        app: app.id, profile: profile.id, requirement: slot.requirement, provider: slot.provider, reuseCompleted: false,
        ...(rejected === null ? {} : { reconnectAccount: rejected }),
      });
    }
    const account = await executor.executor.accountConnections.submit({
      connection: connection.id as never,
      owner: owner as never,
      method: method as never,
      label: connectionName,
      fields: payload as never,
    });
    await finalizeV2Connection(executor, app.id, profile.id);
    const ready = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
    let usable = ready.enabled && ready.status === "ready";
    if (usable) {
      try {
        usable = await verifiedSelectedAccount(executor, ready);
      } catch (cause) {
        // The account was submitted; a failed read-back is not a failed save.
        return connectionFailed(classifyConnectionError(cause, { phase: "read" }),
          "The key was saved, but the account could not be confirmed. Check Plugins before trying again.");
      }
    }
    if (!usable) return profileSetupFailure(ready, integration);
    const verification = await keySetupVerification(executor, app);
    await resetProviderHealth(caller, integration, `${profile.id}:${account.id}`,
      { authenticationVerified: verification === "authentication_verified" });
    return { status: "connected", account: account.label ?? null, verification };
  } catch (cause) {
    if (isV2Tag(cause, "AccountFieldsInvalid", "CredentialsError", "AuthMethodInvalid")) {
      return {
        status: "rejected",
        message: "the service rejected those credentials.",
        failure: connectionFailure("authentication_rejected"),
      };
    }
    throw cause;
  } finally {
    await executor.close();
  }
}

/** Removes one saved connection profile and the account only it used. */
export async function removeV2Connection(
  caller: OrgCaller,
  integration: string,
  name: string,
  audience: ConnectionAudience
): Promise<ConnectionRemoved> {
  return withV2ConnectorLock(caller, integration, () => removeV2ConnectionLocked(caller, integration, name, audience));
}

async function removeV2ConnectionLocked(
  caller: OrgCaller,
  integration: string,
  name: string,
  audience: ConnectionAudience
): Promise<ConnectionRemoved> {
  const subject = v2Subject(caller, audience);
  if (subject === null) {
    return connectionFailed(connectionFailure("workspace_permission_denied"), "that connection is not yours to remove.");
  }
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    if (app === undefined) return { status: "removed" };
    const profile = await v2ProfileFor(executor, app, subject, name);
    if (profile === null) return { status: "removed" };
    const composio = composioRegistration(integration);
    if (composio !== null) {
      const rows = await query<{ remote_user_id: string; remote_account_id: string }>(
        "SELECT remote_user_id,remote_account_id FROM executor_composio_connections WHERE org_id=$1 AND integration=$2 AND profile_id=$3 AND subject=$4",
        [caller.orgId, integration, profile.id, subject]);
      if (rows[0] !== undefined) await removeComposioAccount(composio, rows[0].remote_user_id, rows[0].remote_account_id);
    }
    await removeProfileAndUnusedAccounts(executor.executor, profile);
    if (composio !== null) await query("DELETE FROM executor_composio_connections WHERE org_id=$1 AND integration=$2 AND profile_id=$3 AND subject=$4",
      [caller.orgId, integration, profile.id, subject]);
    return { status: "removed" };
  } finally {
    await executor.close();
  }
}

/** Reconciles a pending account profile after setup completes on the executor side. */
export async function finishV2ConnectionSetup(
  caller: OrgCaller,
  integration: string,
  name: string,
  audience: ConnectionAudience
): Promise<KeySaved> {
  // Setup never opens a retired Google connector, even one awaiting removal.
  if (retiredGoogleIntegration(integration)) return connectionFailed(connectionFailure("request_rejected"), RETIRED_GOOGLE_MESSAGE);
  return withV2ConnectorLock(caller, integration, () => finishV2ConnectionSetupLocked(caller, integration, name, audience));
}

async function finishV2ConnectionSetupLocked(
  caller: OrgCaller,
  integration: string,
  name: string,
  audience: ConnectionAudience
): Promise<KeySaved> {
  const subject = v2Subject(caller, audience);
  if (subject === null) {
    return connectionFailed(
      connectionFailure("workspace_permission_denied"),
      "a personal connection needs its verified workspace member."
    );
  }
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    if (app === undefined) return { status: "not_configured" };
    if (v2AccountSlot(app) === null && (v2ConnectorTemplate(integration)?.auth.length ?? 0) > 0) {
      return connectionFailed(connectionFailure("provider_configuration_invalid"));
    }
    const profile = await v2ProfileFor(executor, app, subject, name);
    if (profile === null) return { status: "not_configured" };
    if (v2AccountSlot(app) !== null && selectedAccountId(profile) === null) {
      // Starting OAuth creates a profile before authorization. A key setup
      // retry may leave the same kind of pending profile. Neither is connected.
      return connectionFailed(
        connectionFailure("authorization_incomplete"),
        "this connection has no authorized account yet."
      );
    }
    await finalizeV2Connection(executor, app.id, profile.id);
    const ready = await executor.executor.apps.profiles.get({ app: app.id as never, profile: profile.id as never });
    if (!ready.enabled || ready.status !== "ready") {
      return profileSetupFailure(ready, integration);
    }
    if (v2AccountSlot(app) !== null) {
      // A readable profile is not proof the saved account still exists.
      let accountVerified: boolean;
      try {
        accountVerified = await verifiedSelectedAccount(executor, ready);
      } catch (cause) {
        return connectionFailed(classifyConnectionError(cause, { phase: "read" }));
      }
      if (!accountVerified) {
        return connectionFailed(
          connectionFailure("authorization_incomplete"),
          "this connection has no authorized account yet."
        );
      }
    }
    return { status: "connected", account: await accountLabel(executor, profile) };
  } finally {
    await executor.close();
  }
}

/** Live v2 inventory: deployed apps under puffle's owner plus this caller's profiles. */
export async function inventoryV2(
  caller: OrgCaller,
  /** A key still being read may be passed as its promise, so Puffle's records start loading beside it. */
  options: { includeTools?: boolean; credentialKey?: string | Promise<string | null> } = {}
): Promise<ExecutorInventory> {
  // Puffle's own records do not depend on the executor, so they load while it
  // opens. Every connection read waits on this, so it must not queue reads that
  // could share a round trip.
  const records = Promise.all([
    providerHealth(caller),
    verifiedProviderAuthentication(caller),
    options.includeTools === false ? Promise.resolve([]) : embeddedRules(caller.orgId),
    embeddedMigratedPolicy(caller.orgId),
    // Registrations a setup flow created but never finished are litter, not
    // plugins. The ledger proves the flow is dead; the reap itself re-verifies
    // tenant-wide under the connector lock, so this caller-scoped first pass
    // only decides which apps need that check.
    abandonedConnectionRegistrations(caller.orgId).catch(() => [] as string[]),
  ]);
  // A failed open must not leave the records read unobserved.
  records.catch(() => undefined);
  const credentialKey = await options.credentialKey;
  if (credentialKey === null) return { status: "not_configured" };
  const executor = await openEmbeddedExecutor(caller, credentialKey);
  if (executor === null) return { status: "not_configured" };
  try {
    // Executor failures are awaited first so an outage is reported as the
    // executor's, as before, while Puffle's records keep loading alongside.
    const [apps, metadata] = await Promise.all([listConnectorApps(executor.executor), executor.connectionMetadata()]);
    const [outcomes, verified, rules, migrated, orphans] = await records;
    const profilesByApp = new Map<string, ExecutorProfile[]>();
    for (const profile of metadata.profiles) {
      const profiles = profilesByApp.get(profile.app) ?? [];
      profiles.push(profile);
      profilesByApp.set(profile.app, profiles);
    }
    const accounts = new Map(metadata.accounts.map(account => [`${account.owner}\u0000${account.id}`, account]));
    const orphanRegistrations = new Set(orphans);
    // Custom connectors are read side by side, not one after another.
    const shapes = await Promise.all(apps.map(app =>
      !retiredGoogleIntegration(app.slug) && composioRegistration(app.slug) === null && officialRegistration(app.slug) === null ? deployedConnectorShape(executor, app) : null));
    const integrations: ExecutorIntegration[] = [];
    for (const [position, app] of apps.entries()) {
      // Only present while its removal is being retried; never listed.
      if (retiredGoogleIntegration(app.slug)) continue;
      const official = officialRegistration(app.slug);
      const composio = composioRegistration(app.slug) !== null;
      const deployed = shapes[position] ?? null;
      const protocol = composio ? "api" : deployed?.protocol ?? (official?.kind === "mcp" ? "mcp" : "api");
      const profiles = profilesByApp.get(app.id) ?? [];
      if (orphanRegistrations.has(app.slug) && await reapUnusedV2Registration(caller, executor, app)) continue;
      const freshProfiles = options.includeTools === false ? new Map<string, FreshMigratedPolicyProfile | null>()
        : await v2FreshProfiles(caller, app.slug, profiles, migrated);
      const connections = [];
      for (const profile of profiles) {
        if (profile.status === "removed") continue;
        const health = migratedProfileHealth(migrated,{orgId:caller.orgId,connector:app.slug,profileName:profile.name,subject:profile.subject});
        const accountId = selectedAccountId(profile);
        const account = accountId === null ? undefined : accounts.get(`${accountOwnerForSubject(profile.subject)}\u0000${accountId}`);
        connections.push({
          ...(accountId === null ? {} : { identity: executorConnectionIdentity(profile.id, accountId) }),
          ...(accountId === null || !outcomes.has(`${app.slug}\0${profile.id}:${accountId}`) ? {}
            : { providerHealth: outcomes.get(`${app.slug}\0${profile.id}:${accountId}`)! }),
          ...(accountId !== null && verified.has(`${app.slug}\0${profile.id}:${accountId}`) ? { authenticationVerified: true } : {}),
          ...(health === undefined ? {} : {health}),
          owner: profile.subject === "org" ? "org" : "user",
          name: profile.name ?? profile.id,
          label: account?.label ?? null,
          oauth: account?.method === "oauth",
          member: profile.name === null ? null : privateConnectionMember(profile.name),
          invocationEnabled: health === undefined && profile.enabled && profile.status === "ready"
        });
      }
      const listing = listingsProfile(profiles);
      let tools: ExecutorIntegrationTool[] = [];
      try {
        if (options.includeTools !== false) {
          const [listed, reviewed] = await Promise.all([
            v2ToolsList(executor, app, listing), reviewedMcpReadHints(executor, app)
          ]);
          tools = listed.map((tool) => ({
            name: tool.name,
            description: typeof tool.description === "string" ? tool.description.slice(0, 120) : null,
            readOnly: runReadOnly(app.slug, tool, reviewed),
            destructive: tool.annotations?.destructiveHint ?? null,
            permissions: v2ToolPermissions(caller, app.slug, tool, profiles, rules, migrated,freshProfiles, reviewed),
            inputSchema: tool.inputSchema,
          }));
        }
      } catch {
        tools = [];
      }
      integrations.push({
        slug: app.slug,
        label: official?.name ?? app.name,
        protocol,
        ...(deployed?.displayUrl ? { displayUrl: deployed.displayUrl } : {}),
        connections,
        tools,
      });
    }
    return { status: "ready", integrations, policies: [], isolation: "executor", approvalMode: "interactive" };
  } finally {
    await executor.close();
  }
}

type DeployedConnectorShape = { protocol: "mcp" | "api"; displayUrl: string | null };

/** Shapes already read, by org, app and deployment. A deployment never changes, so its shape never goes stale. */
const deployedShapes = new Map<string, DeployedConnectorShape>();
const DEPLOYED_SHAPES_LIMIT = 1_000;

/** Read the active source so existing custom MCP apps retain their route type. */
/** What a custom connector's deployed source says about it: its protocol, and the origin it calls, for its logo. */
async function deployedConnectorShape(executor: TenantExecutor, app: ExecutorApp): Promise<DeployedConnectorShape> {
  if (app.activeDeployment === null) return { protocol: "api", displayUrl: null };
  const key = JSON.stringify([executor.orgId, app.id, app.activeDeployment]);
  const known = deployedShapes.get(key);
  if (known !== undefined) return known;
  try {
    const source = await executor.executor.apps.source({ app: app.id as never, owner: PUFFLE_OWNER as never });
    // The source read is of the active deployment; one promoted since is read again next time.
    const index = source.files.find(file => file.path === "index.ts")?.content;
    const shape: DeployedConnectorShape = index === undefined ? { protocol: "api", displayUrl: null } : {
      protocol: /from ["']apps\/mcp(?:\/stdio)?["']/u.test(index) ? "mcp" : "api",
      displayUrl: connectorDisplayOrigin(source.files),
    };
    if (String(source.id) === String(app.activeDeployment)) {
      if (deployedShapes.size >= DEPLOYED_SHAPES_LIMIT) deployedShapes.delete(deployedShapes.keys().next().value!);
      deployedShapes.set(key, shape);
    }
    return shape;
  } catch {
    return { protocol: "api", displayUrl: null };
  }
}

/**
 * What a ready key account proves. A remote MCP connector builds each account's
 * tools by calling the provider with that account's credentials, so a ready
 * profile means the provider answered them. That proves authentication only
 * when the same endpoint refuses a request without credentials; a public
 * catalog proves nothing. OpenAPI catalogs come from the spec, never the
 * provider. No provider tool runs here, so nothing is spent or written.
 */
async function keySetupVerification(executor: TenantExecutor, app: ExecutorApp): Promise<"authentication_verified" | "unverified"> {
  const endpoint = await deployedMcpEndpoint(executor, app);
  if (endpoint === null) return "unverified";
  try {
    const response = await keyedApiRequest(endpoint, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "puffle-setup-check", version: "1" },
      } }),
      maxBodyBytes: 64 * 1024,
    });
    return response.status === 401 || response.status === 403 ? "authentication_verified" : "unverified";
  } catch {
    return "unverified";
  }
}

/** The fixed endpoint of a deployed remote MCP connector, read from its
 * generated source. Per-account or query-string endpoints are not probed. */
async function deployedMcpEndpoint(executor: TenantExecutor, app: ExecutorApp): Promise<string | null> {
  if (app.activeDeployment === null) return null;
  try {
    const source = await executor.executor.apps.source({ app: app.id as never, owner: PUFFLE_OWNER as never });
    const index = source.files.find(file => file.path === "index.ts")?.content ?? "";
    if (!/from ["']apps\/mcp["']/u.test(index)) return null;
    const literal = /\burl: ("(?:[^"\\\n]|\\.)*"),\n/u.exec(index)?.[1];
    if (literal === undefined) return null;
    const endpoint: unknown = JSON.parse(literal);
    return typeof endpoint === "string" ? endpoint : null;
  } catch {
    return null;
  }
}

/** Tools only materialize per bound account, so a profile must scope the listing. */
const listingsProfile = (profiles: readonly ExecutorProfile[]): ExecutorProfile | undefined =>
  profiles.find((profile) => profile.enabled && profile.status === "ready") ??
  profiles.find((profile) => profile.status !== "removed");

async function v2FreshProfiles(caller:OrgCaller,integration:string,profiles:readonly ExecutorProfile[],program:MigratedPolicyProgram|null){
  const proofs=new Map<string,FreshMigratedPolicyProfile|null>();
  if(program===null)return proofs;
  for(const profile of profiles){
    if(program.accounts.some(a=>a.connector===integration&&a.targetName===profile.name&&(a.scope==="org"?profile.subject==="org":a.member===profile.subject)))continue;
    proofs.set(profile.id,await readFreshMigrationProfile(caller,program,{connector:integration,profileId:profile.id,profileName:profile.name,scope:profile.subject==="org"?"org":"user"}));
  }
  return proofs;
}

function v2ToolPermissions(caller: OrgCaller, integration: string, tool: ExecutorTool,
  profiles: readonly ExecutorProfile[], rules: readonly EmbeddedRule[], migrated: MigratedPolicyProgram | null,freshProfiles:ReadonlyMap<string,FreshMigratedPolicyProfile|null>,
  reviewed = false): NonNullable<ExecutorIntegrationTool["permissions"]> {
  const orgChoice = rules.find(rule => rule.connector === integration && rule.tool === tool.name && rule.scope === "org")?.choice ?? null;
  const userChoice = rules.find(rule => rule.connector === integration && rule.tool === tool.name && rule.scope === "user"
    && rule.memberKey === connectionMemberId(memberId(caller)))?.choice ?? null;
  return profiles.map(profile => {
    const owner = profile.subject === "org" ? "org" as const : "user" as const;
    const personal = owner === "user" ? userChoice : null;
    const fallback = embeddedDefaultRule({name: tool.name, destructive: tool.annotations?.destructiveHint, readOnly: tool.readOnly ?? tool.annotations?.readOnlyHint,
      readOnlyVerified: tool.readOnlyVerified, readOnlyReviewed: reviewed, connector: integration});
    const fresh=freshProfiles.get(profile.id);
    const retained = migrated === null ? null : migratedPolicyDecision(migrated, {
      orgId:caller.orgId,connector:integration,profileName:profile.name,scope:owner,member:memberId(caller),tool:tool.name,...(fresh?{freshProfile:fresh}:{})
    });
    const current=embeddedEffectiveRule(orgChoice,userChoice,fallback);
    const choice = fresh?embeddedEffectiveRule(current,retained,current):embeddedRetainedRule(orgChoice,personal,retained,fallback);
    return { owner, connection: profile.name ?? profile.id,
      action: choice === "allow" ? "approve" : choice === "ask" ? "require_approval" : "block",
      source: migrated !== null || orgChoice !== null || personal !== null ? "user" : "plugin-default" };
  });
}

async function upgradeComposioRuntime(executor: TenantExecutor, app: ExecutorApp): Promise<ExecutorApp> {
  const registration = composioRegistration(app.slug);
  if (registration === null || app.owner !== PUFFLE_OWNER) return app;
  const retained = await executor.executor.apps.source({ app: app.id as never });
  const updated = composioRuntimeUpgrade(registration, retained.files, { includeCurrent: true });
  if (updated === null) return app;
  const profiles = await executor.executor.apps.profiles.list({ app: app.id as never, owner: PUFFLE_OWNER as never });
  const changed = retained.files[0]?.content !== updated;
  const deployed = changed ? await deployConnector(executor.executor, {
    name: app.slug, app: app.id, files: [{ path: "index.ts", content: updated }],
  }) : { app };
  // SDK deployments invalidate setup status. Restore only previously ready
  // profiles through its normal reconciliation; pending consent stays pending.
  for (const profile of profiles) {
    const previouslyReady = profile.status === "pending"
      && "reconciledDeployment" in profile && typeof profile.reconciledDeployment === "string"
      && "reconciledRevision" in profile && profile.reconciledRevision === profile.revision;
    if (profile.enabled && (changed && profile.status === "ready"
      || previouslyReady)) {
      await executor.executor.apps.profiles.reconcile({ app: app.id as never, profile: profile.id as never });
    }
  }
  if (changed) console.info("Composio connector runtime upgraded", { toolkit: registration.toolkit, revision: "manual-redirect" });
  return deployed.app;
}

const pendingCatalogs = new WeakMap<TenantExecutor, Map<string, Promise<ExecutorTool[]>>>();

async function v2ToolsList(
  executor: TenantExecutor,
  app: ExecutorApp,
  profile?: ExecutorProfile,
  options: { live?: boolean } = {}
): Promise<ExecutorTool[]> {
  let pending = pendingCatalogs.get(executor);
  if (!pending) { pending = new Map(); pendingCatalogs.set(executor, pending); }
  const key = JSON.stringify([app.id, app.activeDeployment, profile?.id, profile?.revision, options.live === true]);
  const existing = pending.get(key);
  if (existing) return existing;
  const read = loadV2ToolsList(executor, app, profile, options);
  pending.set(key, read);
  try { return await read; }
  finally { if (pending.get(key) === read) pending.delete(key); }
}

async function loadV2ToolsList(
  executor: TenantExecutor,
  app: ExecutorApp,
  profile?: ExecutorProfile,
  options: { live?: boolean } = {}
): Promise<ExecutorTool[]> {
  if (profile === undefined && Object.keys(app.requirements.accounts).length > 0) return [];
  app = await upgradeComposioRuntime(executor, app);
  const items: ExecutorTool[] = [];
  let cursor: string | undefined;
  const sdk = options.live === true ? executor.liveExecutor : executor.executor;
  do {
    const page = await sdk.tools.list({
      app: app.id as never,
      ...(app.activeDeployment === null ? {} : { deployment: app.activeDeployment as never }),
      ...(profile === undefined ? {} : { profile: profile.id as never, expectedProfileRevision: profile.revision }),
      ...(cursor === undefined ? {} : { cursor: cursor as never }),
    });
    items.push(...page.items);
    cursor = page.next;
  } while (cursor !== undefined);
  return composioRegistration(app.slug) === null ? items : items.map(tool => ({
    ...tool, inputSchema: composioPublishedSchema(tool.inputSchema),
  }));
}

/** One connector's live tools for the catalog read behind fixed operations. */
export async function integrationToolsV2(
  caller: OrgCaller,
  integration: string,
  contract?: ExecutorIntegrationToolsContract
): Promise<ExecutorIntegrationToolsResult> {
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    // A retired Google connector awaiting removal is treated as already gone.
    if (app === undefined || retiredGoogleIntegration(app.slug)) return { status: "failed", message: "the connector is unavailable" };
    const rules = await embeddedRules(caller.orgId);
    const migrated = await embeddedMigratedPolicy(caller.orgId);
    let tools: ExecutorTool[];
    let profiles: ExecutorProfile[];
    if (contract !== undefined) {
      const profile = await v2ProfileFor(
        executor,
        app,
        contract.owner === "org" ? "org" : memberId(caller),
        contract.connection
      );
      if (profile === null) return { status: "failed", message: "the connector is unavailable" };
      if (contract.verifyAccount && (!profile.enabled || profile.status !== "ready"
        || v2AccountSlot(app) !== null && !await verifiedSelectedAccount(executor, profile))) {
        return { status: "failed", message: "the selected account is not ready" };
      }
      profiles = [profile];
      tools = await v2ToolsList(executor, app, profile);
    } else {
      profiles = await subjectProfiles(executor.executor, app.id, memberId(caller));
      tools = await v2ToolsList(executor, app, listingsProfile(profiles));
    }
    const freshProfiles=await v2FreshProfiles(caller,integration,profiles,migrated);
    return {
      status: "ready",
      targetResources: connectorTargetResources(integration),
      ...(contract?.verifyAccount ? { verifiedAccountId: `${contract.owner}.${contract.connection}` } : {}),
      tools: tools.filter(tool => contract?.tool === undefined || tool.name === contract.tool).map((tool) => ({
        name: tool.name,
        // Full text: run summarizes it for query and shows it whole in a contract lookup.
        description: typeof tool.description === "string" ? tool.description : null,
        readOnly: runReadOnly(integration, tool),
        destructive: tool.annotations?.destructiveHint ?? null,
        permissions: v2ToolPermissions(caller, integration, tool, profiles, rules, migrated,freshProfiles),
        inputSchema: tool.inputSchema,
        ...(contract === undefined
          ? {}
          : { accounts: [{ owner: contract.owner, connection: contract.connection }] }),
      })),
    };
  } finally {
    await executor.close();
  }
}

/**
 * The codemode path a fixed operation takes on v2: `app.profiles.<id>.<tool>`
 * for both credentialed and public account-free connectors.
 */
export async function v2OperationPath(
  caller: OrgCaller,
  integration: string,
  owner: string,
  connection: string,
  tool: string
): Promise<string | null> {
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return null;
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    if (app === undefined) return null;
    const subject = owner === "org" ? "org" : memberId(caller);
    const profile = await v2ProfileFor(executor, app, subject, connection);
    if (profile === null) return null;
    return `${integration}.profiles.${codemodeToolPath(profile.id)}.${codemodeToolPath(tool)}`;
  } finally {
    await executor.close();
  }
}

/** Verifies a selected v2 account and one task tool without invoking the provider. */
export async function verifyV2ConnectionTool(
  caller: OrgCaller,
  integration: string,
  accountId: string,
  tool: string
) {
  const [owner, name, extra] = accountId.split(".");
  if (extra || !name || (owner !== "org" && owner !== "user")) return { status: "unavailable" as const };
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "unavailable" as const };
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    if (app === undefined) return { status: "unavailable" as const };
    const subject = owner === "org" ? "org" : memberId(caller);
    if (owner === "user" && privateConnectionMember(name) !== connectionMemberId(memberId(caller))) {
      return { status: "unavailable" as const };
    }
    const profile = await v2ProfileFor(executor, app, subject, name);
    if (profile === null) return { status: "unavailable" as const };
    if (!profile.enabled || profile.status !== "ready") return { status: "setup_incomplete" as const };
    if (v2AccountSlot(app) !== null && !await verifiedSelectedAccount(executor, profile)) return { status: "setup_incomplete" as const };
    const tools = await v2ToolsList(executor, app, profile);
    return tools.some((entry) => entry.name === tool)
      ? { status: "tools_ready" as const, tool, accountId }
      : { status: "unavailable" as const };
  } finally {
    await executor.close();
  }
}

/** A stable revision token for the OAuth-app retry ledger on v2. */
export async function v2OAuthAppRevision(caller: OrgCaller, integration: string): Promise<string> {
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return "unconfigured";
  try {
    const app = await connectorAppBySlug(executor.executor, integration);
    return createHash("sha256")
      .update(JSON.stringify([app?.id ?? null, app?.activeDeployment ?? null]))
      .digest("hex");
  } finally {
    await executor.close();
  }
}

/** Cancels the pending v2 connection for one OAuth state row. */
export async function cancelV2OAuthState(
  caller: OrgCaller,
  connection: string,
  audience: ConnectionAudience = { shared: true }
): Promise<void> {
  const subject = v2Subject(caller, audience);
  if (subject === null) return;
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return;
  try {
    await executor.executor.accountConnections
      .cancel({ connection: connection as never, owner: accountOwnerForSubject(subject) as never })
      .catch(() => undefined);
  } finally {
    await executor.close();
  }
}

/**
 * Installs an official connector definition on the embedded executor. The
 * official template is the same reviewed registration v1 writes through
 * generated catalog code, compiled into app source and deployed directly.
 */
export async function ensureV2OfficialDefinition(caller: OrgCaller, slug: string): Promise<void> {
  return withV2ConnectorLock(caller, slug, () => ensureV2OfficialDefinitionLocked(caller, slug));
}

async function ensureV2OfficialDefinitionLocked(caller: OrgCaller, slug: string): Promise<void> {
  const template = v2ConnectorTemplate(slug);
  if (template === null) {
    throw new ConnectionOperationError(connectionFailure("definition_missing"));
  }
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) {
    throw new ConnectionOperationError(connectionFailure("executor_unavailable"));
  }
  try {
    await deployV2Template(executor, template);
  } finally {
    await executor.close();
  }
}

type ParsedRegistration = Extract<RegistrationProgram, { kind: "registration" }>;

/** A model-proposed v1 registration definition translated into a v2 template. */
function v2TemplateForDefinition(definition: ParsedRegistration["definition"]): V2ConnectorTemplate | null {
  const name = typeof definition.name === "string" ? definition.name : String(definition.slug);
  const slug = String(definition.slug);
  const template = definition as Record<string, unknown>;
  const authEntries = (definition.authenticationTemplate ?? []) as readonly Record<string, unknown>[];
  const auth: V2TemplateAuth[] = [];
  for (const method of authEntries) {
    if (method.kind === "oauth2") {
      if (
        typeof method.authorizationUrl === "string" &&
        typeof method.tokenUrl === "string" &&
        Array.isArray(method.scopes)
      ) {
        auth.push({
          kind: "oauth",
          authorizationUrl: method.authorizationUrl,
          tokenUrl: method.tokenUrl,
          scopes: method.scopes.filter((scope): scope is string => typeof scope === "string"),
        });
      } else if (typeof template.endpoint === "string") {
        auth.push({ kind: "oauth", discover: template.endpoint });
      }
      continue;
    }
    if (method.kind === "none") {
      // An unauthenticated remote connector needs no provider method at all.
      continue;
    }
    if (method.type === "apiKey") {
      // One credential carrier total across headers and query parameters.
      const placements: {
        carrier: "header" | "query";
        name: string;
        prefix: string;
      }[] = [];
      const records = [
        ["header", (method.headers ?? {}) as Record<string, unknown>],
        ["query", (method.queryParams ?? {}) as Record<string, unknown>],
      ] as const;
      let malformed = false;
      for (const [carrier, record] of records) {
        for (const [name, placement] of Object.entries(record)) {
          if (!Array.isArray(placement)) {
            malformed = true;
            break;
          }
          const variable = placement.find(
            (part) => typeof part === "object" && part !== null && (part as { type?: unknown }).type === "variable"
          ) as { name?: unknown } | undefined;
          if (variable === undefined || typeof variable.name !== "string") {
            malformed = true;
            break;
          }
          const prefix = placement.filter((part) => typeof part === "string").join("");
          // A prefixed query value is not expressible in a generated OpenAPI
          // binding; header carriers keep their prefix.
          if (carrier === "query" && prefix.length > 0) {
            malformed = true;
            break;
          }
          placements.push({ carrier, name, prefix });
        }
      }
      if (malformed || placements.length !== 1) return null;
      const [credential] = placements;
      if (credential === undefined) return null;
      auth.push({
        kind: "apiKey",
        label: typeof method.label === "string" ? method.label : "API key",
        ...(credential.carrier === "header" ? { header: credential.name } : { query: credential.name }),
        prefix: credential.prefix,
        field: "token",
      });
    }
  }
  if ("transport" in template && typeof template.endpoint === "string") {
    return { slug, name, kind: "mcp", endpoint: template.endpoint, auth };
  }
  if ("endpoint" in template && typeof template.endpoint === "string") {
    return { slug, name, kind: "graphql", endpoint: template.endpoint, auth };
  }
  if ("spec" in template && typeof template.baseUrl === "string") {
    const spec = template.spec as { kind?: unknown; url?: unknown; value?: unknown };
    if (spec.kind === "url" && typeof spec.url === "string") {
      return { slug, name, kind: "openapi", spec: { kind: "url", url: spec.url }, baseUrl: template.baseUrl, auth };
    }
    if (spec.kind === "blob" && typeof spec.value === "string") {
      return { slug, name, kind: "openapi", spec: { kind: "blob", value: spec.value }, baseUrl: template.baseUrl, auth };
    }
  }
  return null;
}

/** Add a documented key method to a generated remote connector without
 * replacing its OAuth method. Only an exact generated-source match permits the
 * rebuild; custom app source must not be silently overwritten. */
async function additiveRemoteKeyTemplate(
  executor: TenantExecutor, app: ExecutorApp, proposed: V2ConnectorTemplate
): Promise<V2ConnectorTemplate | null> {
  if ((proposed.kind !== "mcp" && proposed.kind !== "graphql")
    || proposed.auth.length !== 1 || proposed.auth[0]?.kind !== "apiKey"
    || app.owner !== PUFFLE_OWNER || app.slug !== proposed.slug) return null;
  const slot = v2AccountSlot(app);
  const methods = slot?.providerDefinition.auth;
  if (!slot || !methods || Object.keys(methods).length !== 1) return null;
  const savedOAuth = methods.oauth as Record<string, unknown> | undefined;
  if (!savedOAuth || savedOAuth.type !== "oauth2") return null;
  let oauth: V2TemplateAuth;
  if (savedOAuth.discover === proposed.endpoint) {
    oauth = { kind: "oauth", discover: proposed.endpoint,
      ...(Array.isArray(savedOAuth.scopes) ? { scopes: savedOAuth.scopes as string[] } : {}),
      ...(savedOAuth.tokenEndpointAuthMethod === "client_secret_post" || savedOAuth.tokenEndpointAuthMethod === "client_secret_basic"
        ? { tokenEndpointAuthMethod: savedOAuth.tokenEndpointAuthMethod } : {}) };
  } else if (typeof savedOAuth.authorizationUrl === "string" && typeof savedOAuth.tokenUrl === "string"
    && Array.isArray(savedOAuth.scopes)) {
    oauth = { kind: "oauth", authorizationUrl: savedOAuth.authorizationUrl,
      tokenUrl: savedOAuth.tokenUrl, scopes: savedOAuth.scopes as string[],
      ...(savedOAuth.tokenEndpointAuthMethod === "client_secret_post" || savedOAuth.tokenEndpointAuthMethod === "client_secret_basic"
        ? { tokenEndpointAuthMethod: savedOAuth.tokenEndpointAuthMethod } : {}) };
  } else return null;
  const original: V2ConnectorTemplate = { ...proposed, name: slot.providerDefinition.name, auth: [oauth] };
  const generated = await connectorSource(original);
  const deployed = await executor.executor.apps.source({ app: app.id as never });
  if (!isDeepStrictEqual(
    generated.files.map(file => [file.path, file.content]).sort(),
    deployed.files.map(file => [file.path, file.content]).sort()
  )) return null;
  return { ...original, auth: [oauth, proposed.auth[0]] };
}

/**
 * Registers a chat-proposed connector on the embedded executor after the same
 * documentation gate v1 registrations pass. No model code executes: the parsed
 * definition becomes app source and `apps.deploy` writes it.
 */
export async function registerV2Definition(
  caller: OrgCaller,
  registration: ParsedRegistration,
  context: { sessionId: string; turnId: string; callId: string; skillProvider?: SkillProviderRegistrationScope }
): Promise<ExecutorRun> {
  return withV2ConnectorLock(caller, registration.service, () => registerV2DefinitionLocked(caller, registration, context));
}

async function registerV2DefinitionLocked(
  caller: OrgCaller,
  registration: ParsedRegistration,
  context: { sessionId: string; turnId: string; callId: string; skillProvider?: SkillProviderRegistrationScope }
): Promise<ExecutorRun> {
  if (registration.updateExisting && !canManageWorkspaceConfig(caller)) {
    return { status: "failed", message: "updating a connector definition requires a workspace admin." };
  }
  if (context.skillProvider && (registration.updateExisting
    || !await verifiedSkillProviderScope(caller, context.skillProvider, registration.service))) {
    return { status: "failed", message: "Skill provider setup no longer matches the installed revision." };
  }
  const scope = { orgId: caller.orgId, memberId: memberId(caller), sessionId: context.sessionId };
  await openConnectionRecovery(scope, context.turnId);
  const official = officialRegistration(registration.service);
  const officialTemplate = official === null ? null : v2TemplateForRegistration(official);
  const trustedEndpoint =
    official === null
      ? null
      : official.kind === "mcp" && official.transport === "remote"
        ? official.endpoint
        : official.kind === "openapi"
          ? official.baseUrl
          : null;
  // Only the exact reviewed definition may skip provider-documentation proof.
  // An alternate auth method or endpoint must pass the same gate as custom routes.
  const trusted = official !== null && officialTemplate !== null
    && trustedEndpoint === registration.endpoint
    && isDeepStrictEqual(registration.definition, registrationArguments(official));
  let documentationProof = "trusted-marketplace";
  if (!trusted) {
    documentationProof = (await connectionDocumentationProof(
      scope,
      registration.endpoint,
      "transport" in registration.definition ? "mcp" : "api",
      (registration.definition.authenticationTemplate as readonly Record<string, unknown>[] | undefined)?.some(
        (method) => method.type === "apiKey"
      )
        ? "api_key"
        : undefined,
      context.skillProvider ? registration.service : undefined
    )) ?? "";
    if (!documentationProof) {
      return {
        status: "failed",
        ...(context.skillProvider ? { setupRepair: "verify_route" as const } : {}),
        message:
          context.skillProvider
            ? "Fetch provider-owned endpoint and authentication documentation, then record workspace connection_recovery mode route_check for this exact provider slug, endpoint, protocol and authentication before preparing its form. Do not call connection_connect or request keys during skill installation. A fetched link alone is insufficient."
            : "Call workspace connection_connect first, then fetch provider-owned documentation and record connection_recovery mode route_check for this exact endpoint and protocol. A fetched link alone is insufficient; the active task needs a validated route and authentication evidence.",
      };
    }
  }
  try {
    for (const url of registration.urls) await assertPublicHttpsUrl(url);
  } catch {
    return { status: "failed", message: "The documented endpoint must use public HTTPS without embedded credentials." };
  }
  const proposedTemplate = trusted ? officialTemplate : v2TemplateForDefinition(registration.definition);
  if (proposedTemplate === null) {
    return { status: "failed", message: "This route is not a supported embedded connector definition. Register a documented remote MCP endpoint or an OpenAPI URL/document." };
  }
  const executor = await openEmbeddedExecutor(caller);
  if (executor === null) return { status: "not_configured" };
  try {
    let template: V2ConnectorTemplate = proposedTemplate;
    let additiveSource: Awaited<ReturnType<typeof connectorSource>> | undefined;
    let capabilityUpdate: { addedToolCount: number; toolCount: number } | undefined;
    let readyProfiles: string[] = [];
    const existing = await connectorAppBySlug(executor.executor, registration.service);
    if (existing !== undefined && !registration.updateExisting) {
      return { status: "failed", message: "This connector already exists. A workspace admin must submit updateExisting: true to replace its definition." };
    }
    if (existing !== undefined) {
      let protectedConnections: boolean;
      try {
        protectedConnections = await v2DefinitionHasConnections(executor, existing);
      } catch {
        return { status: "failed", message: "The connector's saved accounts and pending sign-ins could not be checked. Its definition was not changed. Try again once connection state is available." };
      }
      if (protectedConnections && template.kind === "openapi" && existing.owner === PUFFLE_OWNER) {
        if (await pendingExecutorOAuthSignIn(executor.orgId, existing.slug, V2_OAUTH_BINDING)
          || await pendingExecutorKeyAttempt(executor.orgId, existing.slug)) {
          return { status: "failed", message: "Finish or cancel this connector's pending authentication before updating its operations. Its definition and accounts were not changed." };
        }
        const document = await connectorDocument(template);
        validateOpenApiUpdateDocument(document, registration.endpoint);
        const proposed = await connectorSource(template, { document });
        const current = await executor.executor.apps.source({ app: existing.id as never });
        const update = additiveOpenApiSourceUpdate(current.files, proposed.files);
        if (update !== null) {
          additiveSource = proposed;
          capabilityUpdate = update;
          readyProfiles = (await executor.executor.apps.profiles.list({ app: existing.id as never, owner: PUFFLE_OWNER as never }))
            .filter(profile => profile.enabled && profile.status === "ready").map(profile => profile.id);
        }
      }
      if (protectedConnections && additiveSource === undefined) {
        return { status: "failed", message: "This connector has saved accounts or pending sign-ins. Finish or cancel sign-in and remove existing connections before replacing its definition. Its definition and accounts were not changed." };
      }
      if ((template.kind === "mcp" || template.kind === "graphql")
        && template.auth.length === 1 && template.auth[0]?.kind === "apiKey") {
        const additive = await additiveRemoteKeyTemplate(executor, existing, template);
        if (additive !== null) template = additive;
        else if (Object.keys(v2AccountSlot(existing)?.providerDefinition.auth ?? {}).length === 1
          && v2AccountSlot(existing)?.providerDefinition.auth.oauth !== undefined) {
          return { status: "failed", message: "The existing OAuth connector cannot be safely extended from its saved source. Its definition was not changed. Ask a workspace admin to review the connector source before replacing it." };
        }
      }
    }
    // These are read-only preflights. Claim a mutation only once it can start,
    // so canceling a protected sign-in permits a later authorized update.
    const claim = await claimConnectionStep(scope, {
      operation: registration.updateExisting ? "update" : "register",
      service: registration.service,
      route: registration.endpoint.replace(/\/$/u, ""),
      evidence: `${documentationProof}:${createHash("sha256").update(registration.code).digest("hex")}`,
      callId: context.callId,
    });
    if (!claim.allowed) return { status: "failed", message: claim.recovery.instruction };
    try {
      // An explicit authorized update writes the submitted source, never a
      // substituted official template or an unchanged existing definition.
      const app = additiveSource !== undefined && existing !== undefined
        ? capabilityUpdate?.addedToolCount === 0 ? existing : (await deployConnector(executor.executor, {
          name: existing.slug, app: existing.id, files: additiveSource.files
        })).app
        : await deployV2Template(executor, template, { redeploy: true });
      if (capabilityUpdate !== undefined && capabilityUpdate.addedToolCount > 0) {
        for (const profile of readyProfiles) await finalizeV2Connection(executor, app.id, profile);
      }
      const result = { status: "definition_ready" as const, slug: app.slug,
        ...(capabilityUpdate === undefined ? context.skillProvider ? {} : {
          instruction: `The definition is saved but is not connected. Call workspace connection_connect with integration ${app.slug} and preserve the person's requested scope before discovering or invoking tools. For a public no-auth route, omit authentication; do not send authentication none or ask for credentials. Registration alone does not save a connection.`,
        } : { updated: capabilityUpdate.addedToolCount > 0,
          ...capabilityUpdate,
          instruction: "The existing API definition now includes the documented operations. Saved accounts, authentication, approval rules and existing operations are unchanged. Discover the required tool on the existing account and verify an authorized read; do not ask for another key unless the provider rejects that account." }) };
      await settleConnectionStep(scope, claim, "definition_ready");
      if (!registration.updateExisting) {
        await reconcileConnectionDefinition(scope, registration.endpoint, app.slug, {
          methods: v2AuthMethods(template).map((auth) => v2MethodFor(template, auth)),
        });
      }
      return { status: "completed", result, logs: [] };
    } catch (cause) {
      await settleConnectionStep(scope, claim, "outcome_unknown");
      throw cause;
    }
  } finally {
    await executor.close();
  }
}
