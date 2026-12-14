/**
 * One Executor per request, bound to one org's tenant database and key. The
 * org comes from the caller's verified route auth, never from a model argument;
 * nothing here can reach a second tenant's rows.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as BrowserCrypto from "@effect/platform-browser/BrowserCrypto";
import { Context, Deferred, Effect, Exit, Redacted, Schema, Scope } from "effect";
import { HostInputInvalid, ProviderError } from "apps/contracts";
import { FetchHttpClient, HttpClient } from "effect/unstable/http";
import { SqlClient } from "effect/unstable/sql";
import { defaultUrlPolicy } from "@executor-js/utils/url-policy";
import {
  aesGcmCredentials,
  AppProviderFailed,
  runtimeAdapter,
  toEffectRuntime,
  createExecutor,
  makeExecutorStorage,
  type AppRuntime,
  ElicitationFailed,
  type AppId,
  type BlobStorage,
  type Executor,
  type ProfileId,
  type ToolCallResult,
  type WorkflowRuntime,
} from "@executor-js/sdk/core";
import { gitSourceStorage } from "@executor-js/app-source";
import {
  appTargets,
  defaultMcpLimits,
  execute,
  ExecuteResult,
  makeExecutions,
  type InteractionId,
  type McpBackend,
  type McpExecutionResult,
  type McpLimits,
  type PendingInteraction,
} from "@executor-js/mcp";
import { promiseExecutor } from "../../../vendor/executor/packages/sdk/src/implementation/promise.ts";
import {
  type ApprovalRequestId,
  type ElicitationResponse,
} from "@executor-js/sdk/core";
import { callToolContext, type ToolCallContext } from "./approvals.ts";
import { isProvenProviderRefusal, markProviderRefusal, singleRequestOperations } from "./single-request.ts";
import { DEFAULT_CATALOG_CACHE_TTL_MS, withCatalogCache } from "./catalog-cache.ts";
import { postgresBlobStore } from "./blobs.ts";
import { postgresRepositories } from "./sources.ts";
import { acquireTenantExecutorAdmission, type TenantAdmissionFence, type TenantAdmissionLeaseProof } from "./admission.ts";
import { admissionLifecycle, admittedPromiseFacade } from "./admission-lifecycle.ts";
import { tenantDatabaseServices, migrateTenantStorage } from "./database.ts";
import { withOAuthDiagnostics, type OAuthProtocolDiagnostic } from "./oauth-diagnostics.ts";
import { PUFFLE_OWNER, type V2Profile, type V2Account } from "./connections.ts";

export interface ProviderCallTarget {
  readonly connector: string;
  readonly profileId: string;
  readonly accountIds: readonly string[];
}

export interface ProviderCallFailure {
  readonly accountId: string;
  readonly reason: "unauthorized" | "forbidden" | "rate_limited" | "rejected";
  readonly status?: number;
}

const ProviderCallReport = Context.Reference<((failure: ProviderError) => Effect.Effect<void>) | undefined>(
  "puffle/ProviderCallReport", { defaultValue: () => undefined });
const ToolRuntimeStarted = Context.Reference<(() => void) | undefined>(
  "puffle/ToolRuntimeStarted", { defaultValue: () => undefined });
const ProviderInputExpansion = Context.Reference<((input: unknown) => unknown) | undefined>(
  "puffle/ProviderInputExpansion", { defaultValue: () => undefined });

/**
 * Where connector code runs, built per org from that org's blob store. Production
 * uses the Cloudflare runner; local development uses `@puffle/executor/local-runtime`.
 */
export type ConnectorRuntime = (input: {
  readonly orgId: string;
  readonly blobs: BlobStorage;
  readonly executor: Effect.Effect<Executor>;
}) => Effect.Effect<{ readonly runtime: AppRuntime; readonly workflows: WorkflowRuntime }, unknown, Scope.Scope>;

/** The org's tenant database, as `tenantConnectionTls` in @puffle/memory resolves it. */
export interface TenantDatabase {
  readonly url: string;
  readonly ssl: false | { readonly ca?: string; readonly rejectUnauthorized: boolean };
}

export interface TenantExecutorOptions {
  readonly orgId: string;
  /**
   * The verified caller's member identity. Personal profiles belong to it, not
   * to the org: a run can only see and call the profiles its own member created.
   */
  readonly subject: string;
  readonly database: TenantDatabase;
  /** The org's credential key, 32 bytes as hex, opened from the control plane by the caller. */
  readonly credentialKey: string;
  readonly runtime: ConnectorRuntime;
  /** Prepare credentials before a tool listing or an authorized invocation. */
  readonly beforeToolCall?: (integration: string, phase?: "list" | "call") => Promise<void>;
  /**
   * The caller's own authorization for a tool call, answered before the
   * connector's declaration can park it. Returning true hands the tool's host
   * boundary a trusted approval for this one call, so an allowed tool runs
   * once instead of parking and re-dispatching. False parks at the host boundary,
   * including tools without their own approval declaration.
   */
  readonly approveToolCall?: (context: ToolCallContext) => Promise<boolean>;
  /** Host-side invocation boundary, shared by fixed calls and composed programs. */
  readonly guardToolCall?: ToolCallGuard;
  /** Product catalogs may require an explicit saved connection even for public apps. */
  readonly savedConnectionsOnly?: boolean;
  /**
   * The provider input expansion used when the dispatching guard supplies
   * none, including calls with no guard at all. A throw refuses the call
   * before the connector runs, so a host can refuse its own placeholders on
   * every path instead of relying on each caller to attach a guard.
   */
  readonly expandProviderInput?: (input: unknown) => unknown;
  /** Account-bound observation prepared before dispatch. No arguments, credentials or provider prose. */
  readonly observeProviderCall?: (target: ProviderCallTarget) => Promise<(failure: ProviderCallFailure) => Promise<void>>;
  /** Optional safe protocol evidence; never receives callbacks, credentials or response bodies. */
  readonly onOAuthDiagnostic?: (diagnostic: OAuthProtocolDiagnostic) => void;
  /** Timing of each internal stage of a run. Receives names and durations only; never arguments, results or credentials. */
  readonly observeStage?: ExecutorStageObserver;
  /**
   * How long one connector's live tool list is served from memory for this
   * tenant and subject. Default one minute; zero disables. Accounts, policy
   * and the provider call are never cached.
   */
  readonly catalogCacheTtlMs?: number;
  /**
   * How long one model program may run before it is stopped. Default 30 s.
   * A fixed operation is one provider call, so its caller raises this to the
   * provider's own window instead of killing a slow query the provider would
   * have answered.
   */
  readonly programTimeoutMs?: number;
}

/** The stages inside one embedded run that are timed separately. */
export type ExecutorStage = "discovery_list" | "tool_call" | "call_profile" | "call_prepare" | "call_dispatch" | "provider_observe" | "approval_context" | "approval_policy" | "runner_rpc" | "runtime_inspect" | "runtime_build" | "runtime_call";

export interface ExecutorStageTiming {
  /** Epoch milliseconds, so a caller can record the stage as a span with its real start. */
  readonly startedAt: number;
  readonly endedAt: number;
  readonly ok: boolean;
  readonly app?: string;
  readonly tool?: string;
  /** For `runner_rpc`: milliseconds until the runner socket was open. */
  readonly connectMs?: number;
}

export type ExecutorStageObserver = (stage: ExecutorStage, timing: ExecutorStageTiming) => void;

/** Times one Effect and reports it; the observer can never fail the stage. */
export const timedStage = <A, E, R>(
  observe: ExecutorStageObserver | undefined,
  stage: ExecutorStage,
  attributes: { readonly app?: string; readonly tool?: string },
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => observe === undefined ? effect : Effect.suspend(() => {
  const startedAt = Date.now();
  return effect.pipe(Effect.onExit(exit => Effect.sync(() => {
    try {
      observe(stage, { startedAt, endedAt: Date.now(), ok: Exit.isSuccess(exit), ...attributes });
    } catch {
      // Timing is advisory; a broken observer must not change the run.
    }
  })));
});
/** How a guard dispatches one invocation. `expandInput` runs on the input the
 * connector receives, after any approval was recorded: stored invocations and
 * approval requests keep the compact input, only the connector call is expanded. */
export interface ToolCallInvokeOptions {
  readonly expandInput?: (input: unknown) => unknown;
}
/** A false runtimeStarted result proves the SDK stopped before connector
 * execution. Missing evidence is unknown, including for older guard callers. */
export type ToolCallGuard = <T>(context: ToolCallContext, input: unknown,
  invoke: (input: unknown, options?: ToolCallInvokeOptions) => Promise<T>, runtimeStarted?: () => boolean) => Promise<T>;

/** A program's outcome: its value or failure, the tools it called, and connectors it could not reach. */
export type ExecuteOutcome = typeof ExecuteResult.Type;

/** The outcome plus a flag a caller can trust without reading diagnostics: a tool paused for approval. */
export type TenantExecuteOutcome = ExecuteOutcome & { readonly approvalRequired: boolean };

export interface TenantExecutor {
  readonly orgId: string;
  /** Safe status metadata for this verified subject and the org's shared connections. */
  readonly connectionMetadata: () => Promise<{ profiles: readonly V2Profile[]; accounts: readonly Pick<V2Account, "id" | "owner" | "method" | "label">[] }>;
  readonly executor: ReturnType<typeof promiseExecutor>;
  /**
   * The same SDK with the catalog cache bypassed. A write's preflight reads
   * the live contract here, so an unreachable runner refuses the write before
   * dispatch instead of letting a cached list send it into the outage.
   */
  readonly liveExecutor: ReturnType<typeof promiseExecutor>;
  /**
   * Run a model-written program over this org's connectors, the way Executor's MCP
   * `execute` does: discovery through `tools.search`, calls through the connectors,
   * no imports, network or filesystem. A tool that needs approval fails the program.
   */
  readonly execute: (code: string, limits?: Partial<McpLimits>) => Promise<TenantExecuteOutcome>;
  /**
   * The pause-and-resume execution surface. A program that calls a tool whose
   * approval declaration asks first parks instead of failing: `execute` resolves
   * to the pending request and the run stays alive on this executor until
   * `resume` answers it, `discard` cancels it, or the request expires. Resuming
   * requires this same executor, so a caller that parked a program must keep it
   * open; a restarted process can only decline through `executor.tools.resume`.
   */
  readonly executions: {
    readonly call: (caller: string, input: Parameters<McpBackend<Error>["callTool"]>[0], signal?: AbortSignal, context?: ToolCallContext, guard?: ToolCallGuard) => Promise<McpExecutionResult>;
    readonly execute: (caller: string, code: string, signal?: AbortSignal) => Promise<McpExecutionResult>;
    readonly resume: (
      caller: string,
      input: { readonly requestId: string; readonly response: ElicitationResponse },
      signal?: AbortSignal,
      guard?: ToolCallGuard,
    ) => Promise<McpExecutionResult>;
    readonly discard: (caller: string, requestId: string) => Promise<void>;
    readonly pendingInteraction: (caller: string, requestId: string) => Promise<PendingInteraction | undefined>;
  };
  readonly close: () => Promise<void>;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

// Defense in depth: @puffle/memory already refuses these, but a plaintext connection
// off loopback must never be opened here either unless the deployment opted out.
const assertTls = (database: TenantDatabase) => {
  if (database.ssl !== false) return;
  if (LOOPBACK.has(new URL(database.url).hostname)) return;
  if (process.env.MEMORY_POSTGRES_ALLOW_UNVERIFIED_TLS === "1") return;
  throw new Error("executor tenant database needs TLS off loopback");
};

/** The subject shared (org-wide) connections live under. Every member's executor may call them. */
export const SHARED_PROFILE_SUBJECT = "org";

/**
 * Executor's catalog and calls, scoped to one verified member: the org is already
 * verified before a request reaches this executor, and the executor sees only that
 * org's database, but a profile is personal unless it is the org's shared
 * profile. The caller's subject must own the profile, or the profile must be the
 * shared one, on every operation that touches one. Built per request, never shared.
 */
/** Exported for the backend tests; the SDK never sees this seam. */
export const tenantMcpBackend = (
  executor: Executor,
  orgId: string,
  subject: string,
  onApproval: () => void,
  beforeToolCall?: (integration: string, phase?: "list" | "call") => Promise<void>,
  approveToolCall?: (context: ToolCallContext) => Promise<boolean>,
  observeProviderCall?: TenantExecutorOptions["observeProviderCall"],
  guardToolCall?: ToolCallGuard,
  observeStage?: ExecutorStageObserver,
  prepared?: { input: Parameters<McpBackend<Error>["callTool"]>[0]; context: ToolCallContext },
  savedConnectionsOnly = false,
): McpBackend<Error> => {
  // A missing profile and another member's profile get the same answer, so the
  // check reveals nothing about connections the caller does not own. The shared
  // connection is a profile owned by the org subject: every member may invoke it.
  const ownProfile = (app: AppId, profile: ProfileId | undefined) =>
    profile === undefined
      ? Effect.void
      : executor.apps.profiles.get({ app, profile }).pipe(
          Effect.filterOrFail(
            (selected) => selected.subject === subject || selected.subject === SHARED_PROFILE_SUBJECT,
            () => new Error("profile not found"),
          ),
          Effect.mapError(() => new Error("profile not found")),
          Effect.asVoid,
        );
  const prepareCall = (app: AppId, phase: "list" | "call") => beforeToolCall === undefined ? Effect.void
    : executor.apps.get({ app }).pipe(Effect.flatMap(selected =>
      Effect.tryPromise({ try: () => beforeToolCall(selected.slug, phase), catch: () => new Error("connector credential refresh failed") })));
  const observed = <A, E>(input: { readonly app: AppId; readonly profile?: ProfileId | undefined },
    call: Effect.Effect<A, E>): Effect.Effect<A, E | Error> => Effect.gen(function* () {
    if (observeProviderCall === undefined || input.profile === undefined) return yield* call;
    const app = yield* executor.apps.get({ app: input.app });
    const profile = yield* executor.apps.profiles.get({ app: input.app, profile: input.profile });
    const accountIds = Object.values(profile.accounts).flatMap(account => typeof account === "string" ? [account] : account);
    const report = yield* timedStage(observeStage, "provider_observe", { app: String(input.app) }, Effect.tryPromise({
      try: () => observeProviderCall({ connector: app.slug, profileId: profile.id, accountIds }),
      catch: () => new Error("provider status observation unavailable"),
    }));
    return yield* call.pipe(Effect.provideService(ProviderCallReport, error => {
      if (error.accountId === undefined || !accountIds.includes(error.accountId)) return Effect.void;
      const failure: ProviderCallFailure = { accountId: error.accountId, reason: error.reason,
        ...(error.status === undefined ? {} : { status: error.status }) };
      return Effect.tryPromise({ try: () => report(failure),
        catch: () => new Error("provider status observation unavailable") }).pipe(
          Effect.catch(() => Effect.sync(() => console.warn("provider status could not be recorded"))));
    }));
  });
  // A pre-authorization grant for the call's own rules, when the caller
  // supplies one. The context resolves through the same reads a parked
  // request's would; a missing one leaves the call to park as usual.
  const callFacade = approveToolCall === undefined && guardToolCall === undefined ? undefined : promiseExecutor(executor);
  const guarded = <T>(input: Parameters<McpBackend<Error>["callTool"]>[0],
    invoke: (value: unknown, context?: ToolCallContext) => Effect.Effect<T, unknown>, approvalRequestId?: string,
    resolved?: ToolCallContext): Effect.Effect<T, Error> => Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const run = Effect.runPromiseWith(services);
    return yield* Effect.tryPromise({
      try: async signal => {
        if (guardToolCall === undefined || callFacade === undefined) return run(invoke(input.input), { signal });
        // The approval step resolved this call's account and contract moments
        // ago from the same query. Reading the catalog again adds latency only.
        const context = resolved ?? await callToolContext(callFacade, { ...input, profileRevision: input.expectedProfileRevision }, subject);
        if (context === null) throw new Error("The operation's current account and contract could not be verified. Nothing was sent.");
        let started = false;
        return guardToolCall({ ...context, ...(approvalRequestId === undefined ? {} : { approvalRequestId }) }, input.input,
          (value, invokeOptions) => run(invoke(value, context).pipe(
            Effect.provideService(ToolRuntimeStarted, () => { started = true; }),
            Effect.provideService(ProviderInputExpansion, invokeOptions?.expandInput),
          ), { signal }),
          () => started);
      },
      catch: cause => cause instanceof Error ? cause : new Error("The operation could not be completed."),
    });
  });
  const approveCall = approveToolCall === undefined || callFacade === undefined ? () => Effect.succeed(undefined)
    : (input: Parameters<McpBackend<Error>["callTool"]>[0]) =>
      timedStage(observeStage, prepared === undefined ? "approval_context" : "approval_policy", { app: String(input.app), tool: String(input.tool) }, Effect.tryPromise({
        try: async () => {
          const matches = prepared !== undefined && input.app === prepared.input.app
            && input.profile === prepared.input.profile && input.tool === prepared.input.tool
            && input.deployment === prepared.context.deployment
            && input.expectedProfileRevision === prepared.context.profileRevision;
          const context = matches ? prepared!.context : await callToolContext(callFacade, {
            app: input.app,
            ...(input.profile === undefined ? {} : { profile: input.profile }),
            ...(input.deployment === undefined ? {} : { deployment: input.deployment }),
            ...(input.expectedProfileRevision === undefined ? {} : { profileRevision: input.expectedProfileRevision }),
            tool: input.tool,
          }, subject);
          // Retained plugins may still require an exact-input approval. Only a
          // framework advertising this protocol can receive a tool-only grant.
          if (context === null || context.deployment === undefined) throw new Error("tool approval context unavailable");
          const allowed = await approveToolCall(context);
          // Legacy approval binds decoded arguments, which only the connector
          // knows. Let it park before issuing an exact-input resume grant.
          const canGrant = allowed && context.supportsToolOnlyApproval === true;
          return {
            ...(canGrant ? { approval: { tool: input.tool } } : {}),
            requireApproval: !allowed,
            deployment: context.deployment,
            ...(context.profileRevision === undefined ? {} : { expectedProfileRevision: context.profileRevision }),
            // A prepared context is a saved policy snapshot without the current
            // input schema. Only a freshly resolved one can stand in for the guard's.
            ...(matches ? {} : { context }),
          } as const;
        },
        catch: () => new Error("tool approval policy failed"),
      }));
  // Whether a deployment is a generated OpenAPI app, one HTTP request per
  // operation. Read only after a provider refused a call; a deployment's source
  // never changes, so its verdict is kept. A failed read proves nothing.
  const singleRequest = new Map<string, boolean>();
  const singleRequestDeployment = (app: AppId, deployment: unknown): Effect.Effect<boolean> => {
    const key = `${app}\0${String(deployment)}`;
    const known = singleRequest.get(key);
    if (known !== undefined) return Effect.succeed(known);
    return Effect.gen(function* () {
      const found = yield* executor.apps.get({ app });
      const source = yield* executor.apps.source({ app, owner: found.owner, deployment: deployment as never });
      const verdict = singleRequestOperations(source.files);
      if (singleRequest.size >= 256) singleRequest.clear();
      singleRequest.set(key, verdict);
      return verdict;
    }).pipe(Effect.catchCause(() => Effect.succeed(false)));
  };
  const REFUSED = new Set([401, 403, 429]);
  // Marks a provider's refusal as proof that nothing was done, for the
  // invocation boundary and the retry below, only for a one-request operation.
  const proveRefusal = <A>(app: AppId, deployment: unknown, value: A): Effect.Effect<A> => {
    const record = value !== null && typeof value === "object" ? value as { status?: unknown; provider?: { status?: unknown } } : undefined;
    const status = record?.provider?.status ?? record?.status;
    if (record === undefined || typeof status !== "number" || !REFUSED.has(status)) return Effect.succeed(value);
    return singleRequestDeployment(app, deployment).pipe(Effect.map(single => single ? markProviderRefusal(record) as A : value));
  };
  const resumeInvocation: McpBackend<Error>["resumeInvocation"] = (request, response, options) =>
    ownProfile(request.invocation.app, request.invocation.profile).pipe(
      Effect.andThen(() => prepareCall(request.invocation.app, "call")),
      Effect.andThen(() => observed(request.invocation, guarded({ ...request.invocation,
        expectedProfileRevision: request.invocation.profileRevision }, value =>
        JSON.stringify(value) !== JSON.stringify(request.invocation.input)
          ? Effect.fail(new Error("The approved operation changed. Nothing was sent."))
          : executor.tools.resume({ requestId: request.requestId, response }, options).pipe(Effect.flatMap(result =>
            result.status === "failed" && result.provider !== undefined
              ? proveRefusal(request.invocation.app, request.invocation.deployment, result) : Effect.succeed(result))),
          request.requestId))),
    );
  const retryableAllowedCalls = new WeakSet<object>();
  const callOnce = (input: Parameters<McpBackend<Error>["callTool"]>[0], options: Parameters<McpBackend<Error>["callTool"]>[1]) =>
      timedStage(observeStage, "tool_call", { app: String(input.app), tool: String(input.tool) },
        timedStage(observeStage, "call_profile", { app: String(input.app) }, ownProfile(input.app, input.profile))
        .pipe(Effect.andThen(() => timedStage(observeStage, "call_prepare", { app: String(input.app) }, prepareCall(input.app, "call"))))
        .pipe(Effect.andThen(() => approveCall(input)))
        .pipe(Effect.andThen((grant) =>
          observed(input, guarded<ToolCallResult>(input, (value, context) => timedStage(observeStage, "call_dispatch", { app: String(input.app), tool: String(input.tool) }, executor.tools.call(
            { ...(grant === undefined ? input : { ...input, deployment: grant.deployment,
              ...(grant.expectedProfileRevision === undefined ? {} : { expectedProfileRevision: grant.expectedProfileRevision }) }),
              ...(context?.deployment === undefined ? {} : { deployment: context.deployment }),
              ...(context?.profileRevision === undefined ? {} : { expectedProfileRevision: context.profileRevision }),
              input: value as typeof input.input },
            grant === undefined ? options : { ...options, ...(grant.approval === undefined ? {} : { approval: { ...grant.approval,
                ...("input" in grant.approval && value !== undefined ? { input: value as NonNullable<typeof input.input> } : {}) } }),
              requireApproval: grant.requireApproval },
          )).pipe(Effect.catch(error => (error as { _tag?: unknown })._tag === "AppProviderFailed"
            ? proveRefusal((error as { app: AppId }).app, (error as { deployment: unknown }).deployment, error).pipe(Effect.andThen(Effect.fail(error)))
            : Effect.fail(error))), undefined, grant?.context)).pipe(Effect.flatMap(result => {
            if (result.status !== "approval-required" || grant?.requireApproval !== false || !result.invocation) return Effect.succeed(result);
            // Retained connectors need their decoded exact-input grant. Apply
            // the host's saved allow before a review preview is serialized,
            // rechecking policy after the connector has decoded the call.
            return Effect.gen(function* () {
              const current = yield* approveCall({ ...result.invocation, expectedProfileRevision: result.invocation.profileRevision });
              if (current?.requireApproval !== false) return result;
              const resumed = yield* resumeInvocation(result, { action: "accept" }, options);
              // A provider failure keeps its fixed facts, so the run's report and
              // write ledger see a rate limit or refused sign-in as one.
              const retryable = resumed.status === "failed" && resumed.provider?.status === 429
                && current.context?.destructive !== true && isProvenProviderRefusal(resumed);
              if (resumed.status === "failed") allowedCallRefused(result.invocation, resumed.reason, resumed.provider, current.context, retryable,
                isProvenProviderRefusal(resumed));
              if (resumed.status === "failed" && resumed.provider !== undefined) {
                const refused = new AppProviderFailed({
                  app: result.invocation.app, deployment: result.invocation.deployment, ...resumed.provider,
                });
                if (retryable) retryableAllowedCalls.add(refused);
                return yield* Effect.fail(refused);
              }
              if (resumed.status !== "completed") return yield* Effect.fail(new Error(
                `The approved operation could not be completed: ${resumed.status === "failed" ? resumed.reason : resumed.status}`,
              ));
              return resumed;
            });
          }))
        ))
        .pipe(
          Effect.tap((result: ToolCallResult) =>
            result.status === "approval-required" ? Effect.sync(onApproval) : Effect.void,
          ),
        ));
  // An allowed call this host resumed may be refused by its provider with HTTP
  // 429. For a generated OpenAPI operation (one request per call) that proves
  // nothing was done, the invocation boundary settles it as not sent, and since
  // the approval it used is spent, a call the workspace rule allows is asked
  // again from the start after a short wait, twice at most. A spec-registered
  // GET carries no read-only metadata, so the hint is not required. Destructive
  // calls, hand-written connectors and other refusals fail at once.
  // Measured on Preview: with the connector runner slow, a first call took 52 s
  // and the retry ran into the program's time limit, which leaves the outcome
  // unknown and holds the agent. A retry starts only while its wait still fits
  // the window; otherwise the proven refusal is returned, settled and named.
  const callWithRateLimitRetries = (input: Parameters<McpBackend<Error>["callTool"]>[0],
    options: Parameters<McpBackend<Error>["callTool"]>[1], retry: number, startedAt = Date.now()): Effect.Effect<ToolCallResult, Error> =>
    callOnce(input, options).pipe(
      Effect.catch(error => retryableAllowedCalls.has(error) && retryFits(retry, startedAt)
        ? Effect.sleep(ALLOWED_CALL_RATE_LIMIT_WAITS_MS[retry]!).pipe(Effect.andThen(callWithRateLimitRetries(input, options, retry + 1, startedAt)))
        : Effect.fail(error)));
  return {
    listSkills: (input) => executor.skills.list(input),
    readSkill: (input) => executor.skills.read(input),
    authorizeElicitation: (input) =>
      ownProfile(input.app, input.profile).pipe(
        Effect.mapError(() => new ElicitationFailed({ reason: "forbidden" })),
      ),
    listApps: (input = {}) => executor.apps.list(input),
    listTargets: (input) =>
      Effect.gen(function* () {
        const app = yield* executor.apps.get(input);
        const profiles = yield* executor.apps.profiles.list({ ...input, subject });
        const shared =
          subject === SHARED_PROFILE_SUBJECT
            ? []
            : yield* executor.apps.profiles.list({ ...input, subject: SHARED_PROFILE_SUBJECT });
        return appTargets(
          app,
          [...profiles, ...shared],
          yield* executor.accounts.list({ owner: app.owner }),
        ).filter(target => !savedConnectionsOnly || target.kind === "profile");
      }),
    listTools: (input) =>
      timedStage(observeStage, "discovery_list", { app: String(input.app) }, ownProfile(input.app, input.profile)
        .pipe(Effect.andThen(() => prepareCall(input.app, "list")))
        .pipe(Effect.andThen(() => executor.tools.list(input)))),
    callTool: (input, options) => callWithRateLimitRetries(input, options, 0),
    resumeInvocation: (request, response, options) => {
      const resumedAt = Date.now();
      return timedStage(observeStage, "tool_call", { app: String(request.invocation.app), tool: String(request.invocation.tool) },
        resumeInvocation(request, response, options).pipe(Effect.flatMap(result => {
          if (response.action !== "accept" || result.status !== "failed") return Effect.succeed(result);
          if (result.provider?.status !== 429 || !isProvenProviderRefusal(result)) {
            allowedCallRefused(request.invocation, result.reason, result.provider, undefined, false, isProvenProviderRefusal(result));
            return Effect.succeed(result);
          }
          // A parked program's approved call that a one-request operation's
          // provider refused with 429 did nothing, and its approval is spent. When
          // the workspace rule still allows the call without asking and it is not
          // marked destructive, it is asked again from the start after a short wait.
          return Effect.gen(function* () {
            const current = yield* approveCall({ ...request.invocation, expectedProfileRevision: request.invocation.profileRevision });
            const retry = current?.requireApproval === false && current.context?.destructive !== true && retryFits(0, resumedAt);
            allowedCallRefused(request.invocation, result.reason, result.provider, current?.context, retry, true);
            if (!retry) return result;
            yield* Effect.sleep(ALLOWED_CALL_RATE_LIMIT_WAITS_MS[0]!);
            const retried = yield* callWithRateLimitRetries({ app: request.invocation.app, tool: request.invocation.tool,
              ...(request.invocation.profile === undefined ? {} : { profile: request.invocation.profile }),
              input: request.invocation.input as NonNullable<Parameters<McpBackend<Error>["callTool"]>[0]["input"]> }, options, 1, resumedAt)
              .pipe(Effect.catch(error => retryableAllowedCalls.has(error) ? Effect.succeed(undefined) : Effect.fail(error)));
            return retried?.status === "completed" ? retried : result;
          });
        })));
    },
  };
};

const ALLOWED_CALL_RATE_LIMIT_WAITS_MS = [5_000, 10_000];
const ALLOWED_CALL_RETRY_WINDOW_MS = 30_000;
const retryFits = (retry: number, startedAt: number) => retry < ALLOWED_CALL_RATE_LIMIT_WAITS_MS.length
  && Date.now() - startedAt + ALLOWED_CALL_RATE_LIMIT_WAITS_MS[retry]! <= ALLOWED_CALL_RETRY_WINDOW_MS;

/** One fixed-field line when a call this host allowed fails on resume: never input, accounts or bodies. */
function allowedCallRefused(invocation: { readonly app: unknown; readonly tool: unknown }, reason: string,
  provider: { readonly reason: string; readonly status?: number | undefined } | undefined,
  context: Pick<ToolCallContext, "readOnly" | "destructive"> | undefined, retry: boolean, singleRequest: boolean) {
  console.warn(JSON.stringify({ event: "plugin_step", step: "allowed_call_refused", app: String(invocation.app),
    tool: String(invocation.tool), reason, provider: provider === undefined ? null : { reason: provider.reason, status: provider.status ?? null },
    readOnly: context?.readOnly ?? null, destructive: context?.destructive ?? null, singleRequest, retry }));
}

/** The executions store one tenant executor owns: parked programs and their pending requests. */
export interface TenantExecutions {
  readonly executor: Executor;
  /** The executor without the catalog cache. */
  readonly liveExecutor: Executor;
  readonly executions: Effect.Success<ReturnType<typeof makeExecutions>>;
}

/** Effect-level constructor, for callers and tests that keep full failure causes. */
const tenantExecutorEffect = (options: TenantExecutorOptions) =>
  Effect.gen(function* () {
    const services = yield* tenantDatabaseServices(options.orgId, options.database);
    const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(services));
    const storage = yield* makeExecutorStorage({ provider: "postgresql" }).pipe(Effect.provideContext(services));
    yield* migrateTenantStorage(services, storage.migrate.pipe(Effect.provideContext(services)));
    const blobs = postgresBlobStore(sql, options.orgId);
    const ready = yield* Deferred.make<Executor>();
    const { runtime, workflows } = yield* options.runtime({ orgId: options.orgId, blobs, executor: Deferred.await(ready) });
    const native = toEffectRuntime(runtime, blobs);
    // Approval resume returns a bounded failure, so observe before the SDK consumes the typed error.
    // Always wrapped: a guard passed per call may supply an input expansion
    // even when this executor was opened without a guard of its own, and the
    // default expansion must run on calls that have no guard.
    const defaultExpansion = options.expandProviderInput;
    const observedRuntime = runtimeAdapter({
      ...native,
      call: input => Effect.gen(function* () {
        // This runs inside the invocation's Effect context, including approval
        // resumes. False proves the SDK stopped before connector execution.
        // Expand before the start signal: a refused expansion proves nothing was sent.
        // A typed failure, not a defect: the program sees an ordinary refused
        // call and the guard's runtimeStarted() stays false.
        const expand = (yield* ProviderInputExpansion) ?? defaultExpansion;
        const dispatched = expand === undefined ? input : { ...input, input: yield* Effect.try({
          try: () => expand(input.input) as typeof input.input,
          catch: () => new HostInputInvalid(),
        }) };
        const started = yield* ToolRuntimeStarted;
        started?.();
        return yield* native.call(dispatched);
      }).pipe(Effect.tapError(error => Effect.gen(function* () {
        if (!Schema.is(ProviderError)(error)) return;
        const report = yield* ProviderCallReport;
        if (report !== undefined) yield* report(error);
      }))),
    });
    const liveExecutor = yield* createExecutor({
      storage,
      blobs,
      runtime: observedRuntime,
      workflows,
      sources: gitSourceStorage(postgresRepositories(sql, options.orgId)),
      credentials: yield* aesGcmCredentials(Redacted.make(options.credentialKey), globalThis.crypto),
      oauth: {
        httpClient: yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer)),
        clientName: "puffle",
        urlPolicy: defaultUrlPolicy,
      },
    }).pipe(
      Effect.provideContext(services),
      // Web Crypto, as the SDK's own Promise entry point supplies it.
      Effect.provide(BrowserCrypto.layer),
    );
    const executor = withCatalogCache(liveExecutor, options.orgId, options.subject, options.catalogCacheTtlMs ?? DEFAULT_CATALOG_CACHE_TTL_MS);
    yield* Deferred.succeed(ready, executor);
    // Parked programs live in this store and die with this executor's scope.
    const executions = yield* makeExecutions({ ...defaultMcpLimits,
      ...(options.programTimeoutMs === undefined ? {} : { timeoutMs: options.programTimeoutMs }) });
    // Read status in two queries regardless of the number of deployed apps.
    // Never select encrypted credentials, and never include another member.
    // Two independent reads, issued together so a read pays one round trip.
    const connectionMetadata = Effect.all({
      profiles: sql<V2Profile>`
        select id, app, owner, subject, name, enabled, status, revision, accounts
        from executor_installations
        where owner = ${PUFFLE_OWNER} and subject in (${options.subject}, ${SHARED_PROFILE_SUBJECT})
          and status <> 'removed'
        order by case when subject = ${options.subject} then 0 else 1 end, created_at, id`,
      accounts: sql<Pick<V2Account, "id" | "owner" | "method" | "label">>`
        select id, owner, method, label
        from executor_accounts
        where owner in (${PUFFLE_OWNER}, ${options.subject})`,
    }, { concurrency: "unbounded" });
    return { executor, liveExecutor, executions, connectionMetadata };
  });

/**
 * Upstream 2.0.0-beta.0 bug: the Promise facade passes these operations straight to
 * `Effect.flatMap`, which calls a one-parameter continuation with extra internal
 * arguments. Each has a defaulted second parameter, so it receives junk there:
 * `apps.create` fails to insert, and `webhooks.reconcile` would remove instead of
 * reconcile. Pin them to exactly one argument until upstream fixes the facade.
 */
const withUnaryFacadeOperations = (executor: Executor, options: TenantExecutorOptions): Executor => ({
  ...executor,
  apps: {
    ...executor.apps,
    create: (input) => executor.apps.create(input),
    deploy: (input) => executor.apps.deploy(input),
  },
  webhooks: { ...executor.webhooks, reconcile: (input) => executor.webhooks.reconcile(input) },
  accountConnections: {
    ...executor.accountConnections,
    completeOAuth: (input) => withOAuthDiagnostics(executor.accountConnections.completeOAuth(input), options.onOAuthDiagnostic),
  },
});

export interface TenantExecutorMigrationFence extends TenantAdmissionFence { readonly orgId: string; }
export interface TenantExecutorMigrationTrial extends TenantExecutor {
  readonly assertAdmission: () => Promise<TenantAdmissionLeaseProof>;
  /** Any failed SDK operation already retains the privileged lease. Mark an
   * uncertain external validation explicitly even when all SDK calls resolved. */
  readonly close: (intent?: { readonly outcome: "settled" | "uncertain" }) => Promise<void>;
}

const openAdmittedTenantExecutor = async (options: TenantExecutorOptions, fence?: TenantExecutorMigrationFence): Promise<TenantExecutorMigrationTrial> => {
  if (options.orgId.length === 0) throw new Error("executor needs a verified org");
  if (typeof options.subject !== "string" || options.subject.length === 0)
    throw new Error("executor needs a verified member");
  assertTls(options.database);
  if (fence !== undefined && fence.orgId !== options.orgId)
    throw new Error("executor migration trial org does not match its reviewed fence");
  // Shared SQL infrastructure must not supply another request's async context.
  const beforeToolCall = options.beforeToolCall === undefined ? undefined : AsyncLocalStorage.bind(options.beforeToolCall);
  const approveToolCall = options.approveToolCall === undefined ? undefined : AsyncLocalStorage.bind(options.approveToolCall);
  const observeProviderCall = options.observeProviderCall === undefined ? undefined : AsyncLocalStorage.bind(options.observeProviderCall);
  const observeStage = options.observeStage === undefined ? undefined : AsyncLocalStorage.bind(options.observeStage);
  const guardToolCall = options.guardToolCall === undefined ? undefined : AsyncLocalStorage.bind(options.guardToolCall);
  const admission = await acquireTenantExecutorAdmission(options, fence);
  const lifecycle = admissionLifecycle();
  const scope = Effect.runSync(Scope.make());
  try {
    const { executor, liveExecutor, executions, connectionMetadata } = await Effect.runPromise(
      tenantExecutorEffect(options).pipe(Scope.provide(scope)),
    );
    const backend = tenantMcpBackend(executor, options.orgId, options.subject, () => undefined, beforeToolCall, approveToolCall, observeProviderCall, guardToolCall, observeStage, undefined, options.savedConnectionsOnly);
    const opened: TenantExecutorMigrationTrial = {
      orgId: options.orgId,
      connectionMetadata: () => lifecycle.run(() => Effect.runPromise(connectionMetadata)),
      assertAdmission: async () => {
        lifecycle.assertHealthy();
        return lifecycle.run(async () => {
          const owned = await admission.assertOwnedFence();
          lifecycle.assertHealthy();
          return owned;
        });
      },
      executor: admittedPromiseFacade(promiseExecutor(withUnaryFacadeOperations(executor, options)), lifecycle),
      liveExecutor: admittedPromiseFacade(promiseExecutor(withUnaryFacadeOperations(liveExecutor, options)), lifecycle),
      executions: {
        call: (caller, input, signal, context, guard) => Effect.runPromise(executions.execute(caller,
          context === undefined && guard === undefined ? backend : tenantMcpBackend(executor, options.orgId, options.subject, () => undefined,
            beforeToolCall, approveToolCall, observeProviderCall, guard === undefined ? guardToolCall : AsyncLocalStorage.bind(guard) as ToolCallGuard, observeStage, context === undefined ? undefined : { input, context }, options.savedConnectionsOnly),
          "", input), { signal }),
        execute: (caller, code, signal) => Effect.runPromise(executions.execute(caller, backend, code), { signal }),
        resume: (caller, input, signal, guard) =>
          Effect.runPromise(
            executions.resume(caller, guard === undefined ? backend : tenantMcpBackend(executor, options.orgId, options.subject, () => undefined,
              beforeToolCall, approveToolCall, observeProviderCall, AsyncLocalStorage.bind(guard) as ToolCallGuard, observeStage, undefined, options.savedConnectionsOnly), {
              requestId: input.requestId as ApprovalRequestId,
              response: input.response,
            }),
            { signal },
          ),
        discard: (caller, requestId) =>
          Effect.runPromise(executions.discard(caller, requestId as InteractionId)),
        pendingInteraction: (caller, requestId) =>
          Effect.runPromise(executions.pendingInteraction(caller, requestId as InteractionId)),
      },
      execute: async (code, limits) => {
        // A tool paused for approval reaches the program as an error string; the
        // flag below is the structured signal, so the caller never pattern-matches
        // on a message a connector could write.
        let approvalRequired = false;
        const outcome = await Effect.runPromise(
          execute(
            tenantMcpBackend(executor, options.orgId, options.subject, () => {
              approvalRequired = true;
            }, beforeToolCall, approveToolCall, observeProviderCall, guardToolCall, observeStage, undefined, options.savedConnectionsOnly),
            { ...defaultMcpLimits, ...(options.programTimeoutMs === undefined ? {} : { timeoutMs: options.programTimeoutMs }), ...limits },
            code,
          ),
        );
        return { ...outcome, approvalRequired };
      },
      close: (intent) => lifecycle.close(() => Effect.runPromise(Scope.close(scope, Exit.void)),
        () => admission.release(intent?.outcome ?? "settled"),
        fence === undefined ? undefined : () => admission.release("uncertain")),
    };
    return {
      ...opened,
      execute: (code, limits) => lifecycle.run(() => opened.execute(code, limits)),
      executions: admittedPromiseFacade(opened.executions, lifecycle),
    };
  } catch (error) {
    try { await Effect.runPromise(Scope.close(scope, Exit.void)); }
    finally { if (fence !== undefined) await admission.release("uncertain"); }
    if (fence === undefined) await admission.release();
    throw error;
  }
};

/** Ordinary verified runtime access continues to refuse a frozen tenant. */
export const openTenantExecutor = (options: TenantExecutorOptions): Promise<TenantExecutor> => openAdmittedTenantExecutor(options);

/** Trusted migration operator only. The caller separately verifies the frozen
 * source; this factory admits exactly one SDK trial under the current drained
 * target org/fence/epoch before constructing any SDK or connector runtime. */
export const openTenantExecutorMigrationTrial = (options: TenantExecutorOptions, fence: TenantExecutorMigrationFence): Promise<TenantExecutorMigrationTrial> => {
  if (!fence) throw new Error("executor migration trial needs a reviewed frozen fence");
  return openAdmittedTenantExecutor(options, Object.freeze({orgId:fence.orgId,fenceId:fence.fenceId,epoch:fence.epoch}));
};
