export interface ConnectorTarget {
  resource: string;
  locator: string;
  identity: Record<string, string>;
}
type TargetInput = { [key: string]: string | number | boolean | TargetInput };
export interface ConnectorTargetBinding {
  readonly locator: string;
  readonly verification: readonly { tool: string; input: TargetInput; accepts(input: Record<string, unknown>): boolean }[];
  resolve(results: readonly unknown[]): Record<string, string> | null;
  covers(operation: string, input: Record<string, unknown>, readOnly: boolean): boolean;
}
export declare function connectorTargetBinding(connector: string, resource: string, locator: string): ConnectorTargetBinding;
export declare function connectorTargetResources(connector: string): string[];
export declare function connectorOperationInput(tool: string, input: unknown,
  binding?: { accountId?: string | null; inputSchema?: unknown }): { operation: string; values: Record<string, unknown> | null };
export declare function connectorTargetVerificationInput(tool: string, input: TargetInput,
  binding: { accountId?: string | null; inputSchema?: unknown }): TargetInput;
/**
 * The surface of @puffle/executor that puffle's own code uses. dist/ is a bundle with
 * no declarations of its own, and declarations generated from src/ would name the
 * vendored SDK's packages, which puffle cannot resolve. src/api-check.ts fails the
 * package typecheck if the implementation drifts from these types.
 */

/** An org's tenant database, as tenantConnectionTls in @puffle/memory resolves it. */
export interface TenantDatabase {
  readonly url: string;
  readonly ssl: false | { readonly ca?: string; readonly rejectUnauthorized: boolean };
}

/** Where connector code runs. Only this package's factories produce one. */
export type ConnectorRuntime = (input: never) => unknown;

export interface CloudflareRunnerOptions {
  /** The runner Worker's https origin. */
  readonly url: string;
  /** The runner's bearer token. It authorizes compute only; it carries no tenant identity. */
  readonly token: string;
  /** Maximum time for one runner request. Default 90 seconds. */
  readonly requestTimeoutMs?: number;
  /** Enable after the runner exposes invokeLazy. Existing runners use inline builds. */
  readonly lazyBuilds?: boolean;
  /** Timing of each runner round trip: durations only, never payloads or credentials. */
  readonly observe?: ExecutorStageObserver;
  /** Sockets opened ahead of the next round trip; each is used once. Default 1; 0 disables. */
  readonly warmSockets?: number;
  /** How long an unused warm socket stays open. Default 20 seconds. */
  readonly warmSocketIdleMs?: number;
}
/** Test hook: closes every warm runner socket. */
export declare function closeWarmRunnerSockets(): void;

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

export interface ExecuteLimits {
  readonly timeoutMs?: number;
  readonly maxToolCalls?: number;
  readonly maxOutputBytes?: number;
}

/** A model program's outcome. */
export interface ExecuteOutcome {
  /** True when a tool call paused for approval; callers must not infer it from the error text. */
  readonly approvalRequired: boolean;
  readonly execution:
    | {
        readonly ok: true;
        readonly value: unknown;
        readonly toolCalls: ReadonlyArray<{ readonly name: string }>;
        readonly logs?: ReadonlyArray<string>;
        readonly truncated?: boolean;
      }
    | {
        readonly ok: false;
        readonly error: { readonly kind: string; readonly message: string };
        readonly toolCalls: ReadonlyArray<{ readonly name: string }>;
        readonly logs?: ReadonlyArray<string>;
        readonly truncated?: boolean;
      };
  readonly unavailableApps: ReadonlyArray<{
    readonly app: string;
    readonly name: string;
    readonly reason: string;
    readonly profile?: string | undefined;
  }>;
}

export interface OAuthProtocolDiagnostic {
  readonly stage: "exchange";
  readonly reason: "request" | "invalid_grant" | "invalid_client" | "invalid_response" | "metadata_missing" | "destination_blocked";
  readonly code?: string;
  readonly status?: number;
  readonly providerError?: string;
  /** A provider's own documented error code, such as Slack's `bad_redirect_uri`. */
  readonly providerDetail?: string;
  readonly field?: string;
}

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
export interface TenantExecutorOptions {
  /** From verified route auth only, never from a model argument. */
  readonly orgId: string;
  /**
   * The verified caller's member identity. Personal profiles belong to it, not
   * to the org: a run can only see and call the profiles its own member created.
   */
  readonly subject: string;
  readonly database: TenantDatabase;
  /** The org's credential key, 32 bytes as hex, opened from the control plane. */
  readonly credentialKey: string;
  readonly runtime: ConnectorRuntime;
  readonly beforeToolCall?: (integration: string) => Promise<void>;
  /**
   * The caller's own authorization for a tool call, answered before the
   * connector's declaration can park it. Returning true hands the tool's host
   * a trusted approval for that one call; anything else parks as usual.
   */
  readonly approveToolCall?: (context: ToolCallContext) => Promise<boolean>;
  readonly guardToolCall?: ToolCallGuard;
  /** Product catalogs may require an explicit saved connection even for public apps. */
  readonly savedConnectionsOnly?: boolean;
  /**
   * The provider input expansion used when the dispatching guard supplies
   * none, including calls with no guard at all. A throw refuses the call
   * before the connector runs.
   */
  readonly expandProviderInput?: (input: unknown) => unknown;
  readonly observeProviderCall?: (target: ProviderCallTarget) => Promise<(failure: ProviderCallFailure) => Promise<void>>;
  readonly onOAuthDiagnostic?: (diagnostic: OAuthProtocolDiagnostic) => void;
  /** Timing of each internal stage of a run. Names and durations only; never arguments, results or credentials. */
  readonly observeStage?: ExecutorStageObserver;
  /** How long one connector's live tool list is served from memory for this tenant and subject. Default one minute; zero disables. */
  readonly catalogCacheTtlMs?: number;
  /** How long one model program may run before it is stopped. Default 30 s. */
  readonly programTimeoutMs?: number;
}

export declare const DEFAULT_CATALOG_CACHE_TTL_MS: number;
/** Drops every cached tool list of one tenant. Called after any connection or definition change. */
export declare function invalidateExecutorCatalog(orgId: string): void;
export declare function clearExecutorCatalogCache(): void;
/** True only for a provider refusal the host proved came from a one-request operation. */
export declare function isProvenProviderRefusal(value: unknown): boolean;
/** Host and tests only: records that proof for a value the host checked. */
export declare function markProviderRefusal<T extends object>(value: T): T;
/** How a guard dispatches one invocation. `expandInput` runs on the input the
 * connector receives, after any approval was recorded: stored invocations and
 * approval requests keep the compact input, only the connector call is expanded. */
export interface ToolCallInvokeOptions {
  readonly expandInput?: (input: unknown) => unknown;
}
/** False proves the SDK stopped before connector execution; missing evidence is unknown. */
export type ToolCallGuard = <T>(context: ToolCallContext, input: unknown,
  invoke: (input: unknown, options?: ToolCallInvokeOptions) => Promise<T>, runtimeStarted?: () => boolean) => Promise<T>;

/** The call a parked program was making when it asked for consent. */
export interface EmbeddedToolInvocation {
  readonly app: string;
  readonly tool: string;
  readonly profile?: string | undefined;
  /** The compact input the call was made with; a sandbox file stays a placeholder. */
  readonly input?: unknown;
}

/** A program paused on a consent request; resume answers it, discard cancels it. */
export type EmbeddedPendingInteraction =
  | {
      readonly status: "approval-required";
      readonly requestId: string;
      readonly invocation: EmbeddedToolInvocation;
      readonly elicitation: unknown;
      readonly expiresAt: number;
    }
  | {
      readonly status: "input-required";
      readonly requestId: string;
      readonly tool: EmbeddedToolInvocation;
      readonly elicitation: unknown;
      readonly expiresAt: number;
    };

/** One drive's result: the terminal outcome or the request it parked on. */
export type EmbeddedExecution =
  | {
      readonly status: "completed";
      readonly execution: ExecuteOutcome["execution"];
      readonly unavailableApps: ExecuteOutcome["unavailableApps"];
    }
  | { readonly status: "unavailable"; readonly requestId: string }
  | { readonly status: "busy"; readonly requestId: string }
  | { readonly status: "capacity-exceeded" }
  | EmbeddedPendingInteraction;

/** The answer to a parked request. */
export type EmbeddedResumeResponse =
  | {
      readonly action: "accept";
      readonly content?: { readonly [key: string]: string | number | boolean | string[] };
    }
  | { readonly action: "decline" }
  | { readonly action: "cancel" };

/** The SDK on an open tenant executor, typed where puffle calls it directly. */
export interface EmbeddedExecutorSdk {
  readonly tools: {
    /**
     * Answers a persisted approval request. Works on a fresh executor too: the
     * request row outlives the process, so a restarted caller can still decline.
     * The parked program itself only exists on the executor that ran it.
     */
    readonly resume: (input: {
      readonly requestId: string;
      readonly response: EmbeddedResumeResponse;
    }) => Promise<unknown>;
  };
}

/** The subject shared (org-wide) connections live under. Every member's executor may call them. */
export declare const SHARED_PROFILE_SUBJECT: "org";

/** puffle's apps, providers and shared accounts all live under one owner. */
export declare const PUFFLE_OWNER: "puffle";

/** A saved account's safe metadata. Credentials never leave the executor. */
export interface ExecutorAccount {
  readonly id: string;
  readonly provider: string;
  readonly method: string;
  readonly label: string;
  readonly owner: string;
  readonly createdAt: Date;
}

/** One OAuth setup probe for a provider method. */
export interface ExecutorOAuthSetup {
  readonly mode: "automatic" | "saved" | "client-required";
  readonly scopes: readonly string[];
  readonly grant: "authorization_code" | "client_credentials";
  readonly tokenEndpointAuthMethod: unknown;
}

/** A provider reference with its definition, as exposed in app requirements. */
export interface ExecutorProvider {
  readonly id: string;
  readonly definition: {
    readonly name: string;
    readonly auth: Readonly<Record<string, unknown>>;
  };
}

/** A pending or bound account connection. */
export interface ExecutorAccountConnection {
  readonly id: string;
  readonly owner: string;
  readonly provider: ExecutorProvider;
  readonly reconnectAccount: ExecutorAccount | null;
  readonly target: {
    readonly app: string;
    readonly profile: string;
    readonly requirement: string;
    readonly name: string;
  } | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly state:
    | { readonly status: "pending" | "cancelled" | "expired" }
    | { readonly status: "completed"; readonly account: ExecutorAccount };
}

export type ExecutorOAuthStart =
  | { readonly status: "redirect"; readonly authorizationUrl: string; readonly expiresAt: Date }
  | { readonly status: "completed"; readonly account: ExecutorAccount };

export interface ExecutorAppProviderRequirement {
  readonly provider: string;
  readonly definition: {
    readonly name: string;
    readonly auth: Readonly<Record<string, unknown>>;
  };
  readonly cardinality: "one" | "many";
}

/** One deployed connector app. */
export interface ExecutorApp {
  readonly id: string;
  readonly owner: string;
  readonly name: string;
  readonly slug: string;
  readonly activeDeployment: string | null;
  readonly requirements: { readonly accounts: Readonly<Record<string, ExecutorAppProviderRequirement>> };
}

/** A subject's account selection on one app: puffle's connection row. */
export interface ExecutorProfile {
  readonly id: string;
  readonly app: string;
  readonly owner: string;
  readonly subject: string;
  readonly name: string | null;
  readonly enabled: boolean;
  readonly status: "pending" | "ready" | "needs-setup" | "failed" | "disabled" | "removing" | "removed";
  readonly revision: number;
  readonly accounts: Readonly<Record<string, string | readonly string[]>>;
}

/** One callable in a deployed app's live definition. */
export interface ExecutorTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
  readonly supportsToolOnlyApproval?: boolean;
  readonly readOnly?: boolean;
  readonly readOnlyVerified?: boolean;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

export interface ExecutorToolPage {
  readonly profile?: string | undefined;
  readonly deployment: string;
  readonly items: readonly ExecutorTool[];
  readonly next?: string | undefined;
}

/** A finished tool call, or a persisted approval request the caller must settle. */
export type ExecutorToolCallResult =
  | { readonly status: "completed"; readonly value: unknown; readonly toolError?: true }
  | {
      readonly status: "approval-required";
      readonly requestId: string;
      readonly invocation: unknown;
      readonly elicitation: unknown;
      readonly expiresAt: number;
    };

export interface ExecutorSourceFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Opaque executor identities: branded nonempty strings in the vendored SDK,
 * kept as plain strings here so puffle compiles without vendored type roots.
 */
export type AccountConnectionId = string;
export type AccountId = string;
export type AppId = string;
export type Cursor = string;
export type DeploymentId = string;
export type HttpUrl = string;
export type OwnerId = string;
export type ProfileId = string;
export type ProviderId = string;
export type ToolName = string;
export type ApprovalRequestId = string;

/** JSON values as the vendored Schema.Json models them. */
export type Json = null | number | boolean | string | readonly Json[] | JsonObject;
export interface JsonObject {
  readonly [key: string]: Json;
}

/** Saved slot -> account ID or account IDs. Empty arrays explicitly select zero for many(). */
export type SelectedAccounts = Readonly<Record<string, AccountId | readonly AccountId[]>>;

/** A member's decision on a pending tool call; content is only an (empty) form echo on accept. */
export type ApprovalResponse =
  | {
      readonly action: "accept";
      readonly content?: Readonly<Record<string, string | number | boolean | readonly string[]>>;
      readonly _meta?: JsonObject;
    }
  | { readonly action: "decline" | "cancel"; readonly _meta?: JsonObject };

/**
 * SDK inputs take branded ids the vendored package does not export for puffle's
 * compiler. Call sites pass ids returned by earlier calls (or cast `as never`),
 * so branded positions are declared `never`: the only call-compatible type that
 * is assignable from the vendored brands and keeps api-check honest.
 */
export interface ExecutorAccountsGroup {
  add(input: {
    owner: never;
    provider: never;
    method: string;
    label: string;
    fields: JsonObject;
  }): Promise<ExecutorAccount>;
  get(input: { account: never; owner?: never }): Promise<ExecutorAccount>;
  provider(input: { account: never; owner?: never }): Promise<ExecutorProvider>;
  list(input?: { provider?: never; owner?: never }): Promise<readonly ExecutorAccount[]>;
  update(input: { account: never; owner?: never; label: string }): Promise<ExecutorAccount>;
  replaceCredentials(input: {
    account: never;
    owner?: never;
    fields: JsonObject;
  }): Promise<ExecutorAccount>;
  remove(input: { account: never; owner?: never }): Promise<{ account: string }>;
}

export interface ExecutorAccountConnectionsGroup {
  oauthSetup(input: {
    owner: never;
    provider: never;
    method: string;
    redirectUri?: never;
  }): Promise<ExecutorOAuthSetup>;
  create(
    input:
      | { owner: never; provider: never; account?: never }
      | {
          owner: never;
          target: { app: never; profile: never; requirement: string };
          account?: never;
        },
  ): Promise<ExecutorAccountConnection>;
  get(input: { connection: never; owner?: never }): Promise<ExecutorAccountConnection>;
  cancel(input: { connection: never; owner?: never }): Promise<ExecutorAccountConnection>;
  submit(input: {
    connection: never;
    owner?: never;
    method: string;
    label: string;
    fields: JsonObject;
  }): Promise<ExecutorAccount>;
  startOAuth(input: {
    connection: never;
    owner?: never;
    method: string;
    label: string;
    redirectUri?: never;
    client?: { clientId: string; clientSecret?: never };
  }): Promise<ExecutorOAuthStart>;
  completeOAuth(input: {
    connection: never;
    callbackUrl: never;
    owner?: never;
  }): Promise<ExecutorAccount>;
}

export interface ExecutorProfilesGroup {
  create(input: {
    app: never;
    owner: never;
    subject: string;
    name?: string;
    accounts: Record<string, never>;
    idempotencyKey: string;
    webhookConfig?: Record<string, Json>;
  }): Promise<ExecutorProfile>;
  get(input: { app: never; profile: never; owner?: never }): Promise<ExecutorProfile>;
  list(input: { app: never; owner?: never; subject?: string }): Promise<readonly ExecutorProfile[]>;
  update(input: {
    app: never;
    profile: never;
    expectedRevision: number;
    accounts: Record<string, never>;
    webhookConfig?: Record<string, Json>;
  }): Promise<ExecutorProfile>;
  setEnabled(input: {
    app: never;
    profile: never;
    expectedRevision: number;
    enabled: boolean;
  }): Promise<ExecutorProfile>;
  reconcile(input: { app: never; profile: never }): Promise<ExecutorProfile>;
  remove(input: { app: never; profile: never }): Promise<unknown>;
}

export interface ExecutorAppsGroup {
  create(input: never): Promise<unknown>;
  deploy(
    input:
      | { owner: never; name: string; files: readonly ExecutorSourceFile[] }
      | { owner: never; app: never; files: readonly ExecutorSourceFile[] }
      | { owner: never; app: never; commit: string },
  ): Promise<{ app: ExecutorApp; deployment: unknown }>;
  get(input: { app: never; owner?: never }): Promise<ExecutorApp>;
  list(input?: { owner?: never }): Promise<readonly ExecutorApp[]>;
  activate(input: {
    app: never;
    owner?: never;
    deployment: never;
    expectedDeployment?: never;
  }): Promise<unknown>;
  rename(input: { app: never; owner?: never; name: string }): Promise<unknown>;
  remove(input: { app: never; owner?: never }): Promise<unknown>;
  deployments(input: { app: never; owner?: never }): Promise<readonly unknown[]>;
  deployment(input: { app: never; owner?: never; deployment: never }): Promise<unknown>;
  source(input: { app: never; owner?: never; deployment?: never }): Promise<{
    readonly files: readonly ExecutorSourceFile[];
    readonly id: DeploymentId;
  }>;
  profiles: ExecutorProfilesGroup;
}

export interface ExecutorToolsGroup {
  list(input: {
    app: never;
    profile?: never;
    expectedProfileRevision?: number;
    deployment?: never;
    cursor?: never;
    limit?: number;
  }): Promise<ExecutorToolPage>;
  call(
    input: {
      app: never;
      profile?: never;
      expectedProfileRevision?: number;
      deployment?: never;
      tool: never;
      input?: Json;
    },
    options?: unknown,
  ): Promise<ExecutorToolCallResult>;
  resume(
    input: { requestId: never; response: ApprovalResponse; owner?: never },
    options?: unknown,
  ): Promise<unknown>;
  pruneApprovals(input?: { owner?: never }): Promise<unknown>;
}

/** The SDK groups puffle uses. */
export interface ExecutorSdk {
  readonly accounts: ExecutorAccountsGroup;
  readonly accountConnections: ExecutorAccountConnectionsGroup;
  readonly apps: ExecutorAppsGroup;
  readonly tools: ExecutorToolsGroup;
}

export interface TenantExecutor {
  readonly orgId: string;
  /** Safe status metadata, restricted to the verified subject and shared connections. */
  readonly connectionMetadata: () => Promise<{
    profiles: readonly ExecutorProfile[];
    accounts: readonly Pick<ExecutorAccount, "id" | "owner" | "method" | "label">[];
  }>;
  /** Executor's full SDK for this org. Typed where puffle starts to use it. */
  readonly executor: ExecutorSdk & EmbeddedExecutorSdk;
  /** The same SDK with the catalog cache bypassed, for a write's preflight contract read. */
  readonly liveExecutor: ExecutorSdk & EmbeddedExecutorSdk;
  /**
   * Runs a model program over the org's connectors, scoped to the verified member.
   * A tool that needs approval fails it and sets `approvalRequired`.
   */
  readonly execute: (code: string, limits?: ExecuteLimits) => Promise<ExecuteOutcome>;
  /**
   * Pause-and-resume runs on this same executor: `execute` resolves to the pending
   * request instead of failing the program, and `resume` continues it after the
   * caller answers. The parked program lives only in this process; a restarted
   * caller can still decline through the persisted request on `executor`.
   */
  readonly executions: {
    readonly call: (caller: string, input: Parameters<ExecutorToolsGroup["call"]>[0], signal?: AbortSignal, context?: ToolCallContext, guard?: ToolCallGuard) => Promise<EmbeddedExecution>;
    readonly execute: (caller: string, code: string, signal?: AbortSignal) => Promise<EmbeddedExecution>;
    readonly resume: (
      caller: string,
      input: { readonly requestId: string; readonly response: EmbeddedResumeResponse },
      signal?: AbortSignal,
      guard?: ToolCallGuard,
    ) => Promise<EmbeddedExecution>;
    readonly discard: (caller: string, requestId: string) => Promise<void>;
    readonly pendingInteraction: (
      caller: string,
      requestId: string,
    ) => Promise<EmbeddedPendingInteraction | undefined>;
  };
  readonly close: () => Promise<void>;
}

/** One tool call's verified context, decoded for rule lookup and display. */
export interface ToolCallContext {
  /** The app's catalog slug; the stable connector name rules key on. */
  /** Trusted SDK request identity when resuming an approved call. */
  readonly approvalRequestId?: string;
  readonly connector: string;
  /** The app's public name. */
  readonly service: string;
  /** "user" through the member's own profile; "org" on the shared connection. */
  readonly scope: "org" | "user";
  readonly accountLabel: string | null;
  readonly profileId: string | null;
  readonly profileName?: string | null;
  readonly tool: string;
  readonly inputSchema?: unknown;
  readonly destructive?: boolean | null;
  readonly readOnly?: boolean | null;
  readonly readOnlyVerified?: boolean;
  readonly supportsToolOnlyApproval?: boolean;
  readonly deployment?: string;
  readonly profileRevision?: number;
}

/** What a parked program is asking about, decoded for rule lookup and display. */
export interface PendingToolContext extends ToolCallContext {
  readonly requestId: string;
  readonly expiresAt: number;
}

/** A call being invoked now, before any park, as `tools.call` presents it. */
export interface ToolCallQuery {
  readonly app: string;
  readonly profile?: string | undefined;
  readonly deployment?: string | undefined;
  readonly profileRevision?: number | undefined;
  readonly tool: string;
}

/** The profile subject that names the org's shared connection: the org itself. */
export declare function sharedProfileSubject(orgId: string): string;
/** Classify a parked approval request; null when the caller should refuse it. */
export declare function pendingToolContext(
  tenant: TenantExecutor,
  pending: {
    readonly requestId: string;
    readonly invocation: EmbeddedToolInvocation;
    readonly expiresAt: number;
  },
  subject: string,
): Promise<PendingToolContext | null>;

/** The same classification for a call that has not parked yet. */
export declare function callToolContext(
  executor: TenantExecutor["executor"],
  call: ToolCallQuery,
  subject: string,
): Promise<ToolCallContext | null>;

/** The account owner belonging to one profile subject. */
export declare function accountOwnerForSubject(subject: string): string;
/** Every app deployed under puffle's owner. */
export declare function listConnectorApps(executor: ExecutorSdk): Promise<ExecutorApp[]>;
/** Find one deployed app by slug. */
export declare function connectorAppBySlug(executor: ExecutorSdk, slug: string): Promise<ExecutorApp | undefined>;
/** Deploy connector source under puffle's owner; pass an app ID to update it. */
export declare function deployConnector(
  executor: ExecutorSdk,
  input: { name: string; app?: string; files: readonly ExecutorSourceFile[] },
): Promise<{ app: ExecutorApp; deployment: unknown }>;
/** The profiles a subject may see or call on one app: its own plus the shared rows. */
export declare function subjectProfiles(executor: ExecutorSdk, app: string, subject: string): Promise<ExecutorProfile[]>;
/** The single profile puffle keeps per (app, subject). */
export declare function subjectProfile(
  profiles: readonly ExecutorProfile[],
  subject: string,
): ExecutorProfile | undefined;
/** Find or create the subject's profile on an app, then reconcile it. */
export declare function ensureSubjectProfile(
  executor: ExecutorSdk,
  app: ExecutorApp,
  subject: string,
): Promise<ExecutorProfile>;
/** Select accounts on a profile, then reconcile it. */
export declare function selectProfileAccounts(
  executor: ExecutorSdk,
  profile: ExecutorProfile,
  accounts: Record<string, string | string[]>,
): Promise<ExecutorProfile>;
/** All of a profile's tools across pagination. */
export declare function profileTools(
  executor: ExecutorSdk,
  app: ExecutorApp,
  profile: ExecutorProfile,
): Promise<ExecutorTool[]>;
/** Remove a profile and release the accounts no other profile selects. */
export declare function removeProfileAndUnusedAccounts(executor: ExecutorSdk, profile: ExecutorProfile): Promise<void>;
/** The machine-readable tag an SDK error carries, when it is tagged. */
export declare function v2ErrorTag(error: unknown): string | undefined;
export declare function isV2Tag(error: unknown, ...tags: string[]): boolean;

/** A non-secret account field puffle's form asks for, such as a hosted region. */
export interface V2AccountField {
  readonly name: string;
  readonly label: string;
  readonly options?: readonly { readonly value: string; readonly label: string }[];
  readonly defaultValue?: string;
}

export type V2TemplateAuth =
  | {
      readonly kind: "oauth"; readonly discover: string; readonly scopes?: readonly string[];
      readonly tokenEndpointAuthMethod?: "client_secret_post" | "client_secret_basic";
      readonly openApiFlow?: { readonly authorizationUrl: string; readonly tokenUrl: string; readonly scopes: readonly string[] };
    }
  | {
      readonly kind: "oauth"; readonly authorizationUrl: string; readonly tokenUrl: string; readonly scopes: readonly string[];
      readonly tokenEndpointAuthMethod?: "client_secret_post" | "client_secret_basic";
    }
  | {
      readonly kind: "apiKey";
      readonly label: string;
      readonly header: string;
      readonly prefix: string;
      readonly field?: string;
      readonly staticHeaders?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "apiKey";
      readonly label: string;
      readonly query: string;
      readonly prefix: string;
      readonly field?: string;
      readonly staticHeaders?: Readonly<Record<string, string>>;
    }
  | { readonly kind: "basic"; readonly usernameLabel: string; readonly passwordLabel: string }
  | {
      readonly kind: "environment";
      readonly label?: string;
      readonly fields: readonly { readonly name: string; readonly label: string }[];
    };

export type V2ConnectorTemplate = {
  readonly slug: string;
  readonly name: string;
  readonly auth: readonly V2TemplateAuth[];
  readonly accountFields?: readonly V2AccountField[];
  readonly legacy?: boolean;
} & (
  | {
      readonly kind: "mcp" | "graphql";
      readonly endpoint: string;
      readonly remoteTransport?: "auto" | "streamable-http" | "sse";
      readonly endpointField?: {
        readonly name: string;
        readonly values: Readonly<Record<string, string>>;
        readonly defaultValue: string;
      };
    }
  | {
      readonly kind: "openapi";
      readonly spec: { readonly kind: "url"; readonly url: string } | { readonly kind: "blob"; readonly value: string };
      readonly baseUrl?: string;
      readonly displayDomain?: string;
      readonly oauthDiscoveryUrl?: string;
      /** Operations whose read or write nature the reviewed source states
       * outright, such as a POST-only search that only reads. The executor
       * then lists them as queries itself, so every caller agrees. */
      readonly operationKinds?: Readonly<Record<string, "query" | "mutation">>;
      }
  | {
      readonly kind: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly staticEnv?: Readonly<Record<string, string>>;
    }
);

/** Structural v1 registration shape the template translator accepts. */
export type OfficialRegistrationLikeFull = {
  readonly slug: string;
  readonly name: string;
  readonly legacy?: boolean;
  readonly auth:
    | {
        readonly kind: "oauth2";
        readonly manualClient?: { readonly tokenEndpointAuthMethod: "body" | "basic" };
        readonly descriptor?: {
          readonly slug: string;
          readonly authorizationUrl: string;
          readonly tokenUrl: string;
          readonly scopes: readonly string[];
          readonly discoveryUrl?: string;
        };
      }
    | {
        readonly kind: "apikey";
        readonly label: string;
        readonly header: string;
        readonly prefix: string;
        readonly field?: string;
        readonly staticHeaders?: Readonly<Record<string, string>>;
      }
    | { readonly kind: "basic"; readonly usernameLabel: string; readonly passwordLabel: string };
} & (
  | { readonly kind: "mcp"; readonly transport: "remote"; readonly endpoint: string }
  | {
      readonly kind: "mcp";
      readonly transport: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly envVars: readonly string[];
      readonly staticEnv?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "openapi";
      readonly spec: { readonly kind: "url"; readonly url: string } | { readonly kind: "blob"; readonly value: string };
      readonly baseUrl?: string;
      readonly displayDomain?: string;
      /** Non-GET operations Puffle reviewed as reads; they become query kinds. */
      readonly readOnlyOperations?: readonly string[];
      }
);

/** One official registration as a v2 template. */
export declare function v2TemplateForRegistration(
  official: OfficialRegistrationLikeFull,
): V2ConnectorTemplate | null;

/** The hosted Langfuse registration selected per cloud region. */
export declare function langfuseV2Template(
  regions: readonly { value: string; label: string; endpoint: string }[],
): V2ConnectorTemplate;

export interface GeneratedSource {
  readonly files: readonly ExecutorSourceFile[];
  readonly toolCount?: number;
}

/** Source files for one connector template. */
export declare function connectorSource(
  template: V2ConnectorTemplate,
  options?: { document?: unknown },
): Promise<GeneratedSource>;

/** The provider auth method name a template auth kind lands under. */
export declare function authMethodName(auth: V2TemplateAuth): string;

export declare function openTenantExecutor(options: TenantExecutorOptions): Promise<TenantExecutor>;
export interface TenantExecutorMigrationFence extends TenantAdmissionFence { readonly orgId: string; }
export interface TenantExecutorMigrationTrial extends TenantExecutor {
  readonly assertAdmission: () => Promise<TenantAdmissionLeaseProof>;
  readonly close: (intent?: { readonly outcome: "settled" | "uncertain" }) => Promise<void>;
}
export declare function openTenantExecutorMigrationTrial(options: TenantExecutorOptions, fence: TenantExecutorMigrationFence): Promise<TenantExecutorMigrationTrial>;
export declare function cloudflareRunnerRuntime(options: CloudflareRunnerOptions): ConnectorRuntime;

/** Escape a tool or profile name exactly as Executor codemode publishes it. */
export declare function codemodeToolPath(name: string): string;

/** Trusted operator and runtime credential-writer admission. No lease has a TTL. */
export interface TenantAdmissionOptions { readonly orgId: string; readonly database: TenantDatabase; }
export interface TenantAdmissionProof {
  readonly orgId: string;
  readonly state: "open" | "frozen";
  readonly fenceId: string | null;
  readonly epoch: number;
  readonly activeLeases: number;
}
export interface TenantAdmissionFence { readonly fenceId: string; readonly epoch: number; }
export interface TenantAdmissionLeaseProof extends TenantAdmissionFence { readonly orgId: string; readonly leaseId: string; }
export function withTenantExecutorAdmission<A>(options: TenantAdmissionOptions, work: () => Promise<A>, fence?: TenantAdmissionFence): Promise<A>;
export function readTenantExecutorAdmission(options: TenantAdmissionOptions): Promise<TenantAdmissionProof>;
export function freezeTenantExecutorAdmission(options: TenantAdmissionOptions): Promise<TenantAdmissionProof>;
export function resumeTenantExecutorAdmission(options: TenantAdmissionOptions, fence: TenantAdmissionFence): Promise<void>;

/** Close idle database infrastructure during shutdown; refuses active request owners. */
export declare function closeTenantExecutorDatabases(): Promise<void>;
