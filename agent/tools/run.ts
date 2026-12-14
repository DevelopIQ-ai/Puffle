import { tracePluginStep } from "../lib/plugin-trace.ts";
import { fixedOperationTimeoutMs } from "../lib/executor-v2.ts";
import { AUTOMATION_CODE_READ_LIMIT } from "../lib/executor-invocation.ts";
import { withExecutorOperationBatch } from "../lib/executor-operation-scope.ts";
import { recordExecutorBatchOutcome, recordExecutorOutcome } from "../lib/executor-trace-outcome.ts";
import { RUN_OPERATION_ARGUMENT_LIMIT, runOperationArgumentsFit, runOperationArgumentsProblem } from "../lib/run-operation-contract.ts";
import { resolveCatalogIntegration, savedCatalogServices } from "../lib/run-catalog.ts";
import { OFFICIAL_REGISTRATIONS, retiredGoogleIntegration } from "../lib/official-registrations.ts";
import { SANDBOX_FILE_BYTE_LIMIT, SANDBOX_FILE_KEY, resolveSandboxFileArguments } from "../lib/run-sandbox-files.ts";
import { defineTool } from "eve/tools";
import { forEachConcurrent } from "../lib/bounded-concurrency.ts";
import { z } from "zod";
import {
  executorApprovalPending,
  executorIntegrationTools,
  executorInventory,
  modelSafeExecutorContract,
  runExecutorCode,
  runExecutorOperation,
  type ExecutorIntegrationTool,
  type ExecutorIntegration,
  type ExecutorOperationRun
} from "../lib/executor.ts";
import { connectionRecoveryAdvice } from "../lib/connection-recovery-policy.ts";
import {
  automationOperationFingerprint,
  connectedServiceFailureDetails,
  connectedServiceFailureDetailsInLogs
} from "../lib/automation-run-guard.ts";
import { isAutomationPrincipal } from "../lib/automation-run-auth.ts";
import { automationGitHubInstallation, dependencyNeedsOwner, operationDependencyFailure, pinnedAutomationConnection } from "../lib/automation-dependencies.ts";
import { memberId, requireOrgCaller, serviceOrgContext, withOrgScope, type OrgCaller, type OrgScopedContext } from "../lib/org.ts";
import {
  envRequestApprovalMember,
  envRequestIsWrite,
  envRequestSchema,
  planEnvRequest,
  recordEnvRequestApproval,
  claimEnvRequestSend,
  sendEnvRequest,
  settleEnvRequestSend,
  type EnvRequest
} from "../lib/env-variable-request.ts";
import type { EnvVariableRuntimeScope } from "../lib/org-env-variables.ts";
import { captureSessionEvent, sessionEventIdentity } from "../lib/posthog-events.ts";
import { ACCESS_RENEWAL_CLOSURE_NOTICE } from "../lib/access-recovery.ts";
import { gitOperationSchema, runGitOperation } from "../lib/github-git.ts";
import { githubGitPushLedger } from "../lib/github-git-pushes.ts";
import { chatComputerCarriesLogins } from "../lib/chat-computer-logins.ts";
import { connectionRecoveryDisplay, connectionRecoveryForFailure, type ConnectionRecoveryDisplay } from "../lib/connection-card-display.ts";

const MAX_CONTRACT_INPUT_SCHEMA_JSON_CHARACTERS = 40_000;
const CATALOG_CONCURRENCY = 4;
const CATALOG_PAGE_SIZE = 15;
// Page whole contracts instead of clipping away the grammar needed to call them.
const MAX_CATALOG_PAGE_JSON_CHARACTERS = 80_000;
const LEGACY_CATALOG_SLUGS = new Set(OFFICIAL_REGISTRATIONS.filter(service => service.legacy).map(service => service.slug));
const CONNECTABLE_CATALOG_SERVICES: readonly ExecutorIntegration[] = OFFICIAL_REGISTRATIONS
  .filter(service => !service.legacy && !retiredGoogleIntegration(service.slug))
  .map(service => ({
    slug: service.slug, label: service.name, protocol: service.kind === "mcp" ? "mcp" : "api", tools: [], connections: []
  }));

export function automationPluginSetupMessage(connection: string, reason?: string, recovery?: ConnectionRecoveryDisplay): string {
  const slug = connection.split(".")[0];
  const service = slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : "A required app";
  // A replaced account cannot be reconnected once removed, so the owner is
  // told the repair that works: switch the agent to the account now connected.
  const next = recovery?.code === "account_changed"
    ? `The ${service} account this agent was set up with was replaced. If the account connected now is the right one, ask Puffle in this agent's chat to switch the agent to it; Puffle checks it can reach the same resources first.`
    : recovery ? "Use the connection card in this chat to reconnect the original account."
    : "Open Plugins and check this agent owner's original connection and Permissions before resuming.";
  return `${service} needs attention. ${reason ? `${reason} ` : ""}${next} This failed run will not be repeated.`;
}

const codeInput = z.object({
  code: z.string().min(1).max(20_000)
    .describe(`TypeScript over discovered Executor tools. Each invocation follows the same account, permission and retry checks as a fixed operation. A program has a ${fixedOperationTimeoutMs()}ms deadline; local variables are lost on timeout. In an unattended agent, each code program has at most ${AUTOMATION_CODE_READ_LIMIT} connector read-call slots; further reads are refused before dispatch. Read dependent pages in batches within that bound, returning the confirmed count and next cursor after each batch. If a later page fails, catch it and return the confirmed progress with the error. Continue from the last returned cursor in a new code call. Only report complete after the provider's pagination is exhausted.`)
}).strict();

const operationInput = z.object({
  reportDeliveryKey: z.string().min(1).max(512).optional().describe("Normally omitted. The runtime binds a configured report send to its saved report-only continuation."),
  connection: z.string().min(1).max(256)
    .describe("A connection returned by query, such as `linear.org.primary`."),
  tool: z.string().min(1).max(256)
    .describe("The exact integration-relative operation returned by query, such as `issues.list`."),
  arguments: z.record(z.string(), z.unknown())
    .describe(`Arguments for that exact operation, at most ${RUN_OPERATION_ARGUMENT_LIMIT} characters as JSON. For a string argument that holds a file you wrote in the sandbox, pass {"${SANDBOX_FILE_KEY}": "<path>"} and the runtime sends that file's UTF-8 text, up to ${SANDBOX_FILE_BYTE_LIMIT / (1024 * 1024)}MB per file. Relative paths start at /workspace, like bash; use an absolute path for a file in another directory.`)
}).strict().superRefine((input, ctx) => {
  if (!runOperationArgumentsFit(input.arguments)) {
    ctx.addIssue({ code: "custom", path: ["arguments"], message: runOperationArgumentsProblem(input.arguments) });
  }
});

function permissionNote(action: "approve" | "require_approval" | "block" | undefined): { permission?: "asks_each_time" | "blocked" } {
  return action === "require_approval" ? { permission: "asks_each_time" } : action === "block" ? { permission: "blocked" } : {};
}

/** Shared run-tool entrypoint for runtime-authored fixed operations. */
export async function executeRunOperation(...args: Parameters<typeof runExecutorOperation>) {
  const [ctx, input, callId, options] = args;
  const parsed = operationInput.parse(input);
  const caller = requireOrgCaller(ctx);
  const operationStarted = performance.now();
  /* A throw out of the preparation steps is the platform's, not the connected
     service's, so it comes back as a failed result like every other outside
     failure and costs no turn. Nothing past the executor's own dispatch guard
     throws, and an unattended write carries an idempotency key, so asking again
     is always safe. */
  const couldNotPrepare = (cause: unknown): ExecutorOperationRun => {
    console.error("fixed operation could not be prepared", cause);
    return { status: "not_started", message: "the operation could not be prepared, so this attempt sent nothing. Call it again with the same arguments." };
  };
  let identity: Awaited<ReturnType<typeof pinnedAutomationConnection>>;
  try {
    identity = await tracePluginStep("pinned_connection", { orgId: caller.orgId, sessionId: ctx.session.id ?? "", callId },
      () => pinnedAutomationConnection(ctx, parsed.connection));
  } catch (cause) {
    return couldNotPrepare(cause);
  }
  const stages = { preflight: 0, replay: 0, execution: 0 };
  let operation: Awaited<ReturnType<typeof runExecutorOperation>> | undefined;
  let operationError: unknown;
  try {
    operation = await runExecutorOperation(ctx, parsed, callId, {
      ...options,
      ...(identity === null ? {} : { expectedConnectionIdentity: identity }),
      onTiming: (stage, ms) => {
        stages[stage] = ms;
        options?.onTiming?.(stage, ms);
      }
    });
  } catch (cause) {
    operationError = cause;
  }
  const totalMs = Math.round(performance.now() - operationStarted);
  const [integration] = parsed.connection.split(".");
  const sessionId = ctx.session.id;
  const telemetry = sessionId === undefined ? undefined : sessionEventIdentity({ ...ctx.session, id: sessionId });
  const status = operation === undefined ? "runtime_failed"
    : operation.status === "attempted" ? operation.run.status : operation.status;
  const properties = {
    integration: integration ?? "unknown", tool: parsed.tool, status, call_id: callId,
    ...(ctx.session.turn?.id === undefined ? {} : { turn_id: ctx.session.turn.id }),
    total_ms: totalMs, preflight_ms: stages.preflight, replay_ms: stages.replay,
    execution_ms: stages.execution
  };
  console.info(JSON.stringify({ event: "plugin_call", orgId: caller.orgId,
    sessionId, ...properties }));
  recordExecutorOutcome(properties, operation);
  if (telemetry !== undefined) captureSessionEvent(telemetry, "plugin_call", properties);
  if (operation === undefined) return couldNotPrepare(operationError);
  return operation;
}

const contractInput = z.object({
  connection: z.string().min(1).max(256)
    .describe("An exact connection returned by query."),
  tool: z.string().min(1).max(256)
    .describe("The exact integration-relative operation whose live contract is needed.")
}).strict();

const catalogInput = z.object({
  query: z.string().trim().min(1).max(240)
    .describe("A short operation name or a few keywords for connected-service discovery."),
  integration: z.string().trim().min(1).max(128).optional()
    .describe("A canonical slug or unambiguous installed or supported service name."),
  offset: z.number().int().min(0).max(100_000).optional()
    .describe("Pass a query result's nextOffset to read more operations for the same query and integration."),
  integrationOffset: z.number().int().min(0).max(100_000).optional()
    .describe("Pass integrationSelection.nextOffset to read more service choices for the same unresolved integration name.")
}).strict();

const requestInput = z.object({
  request: envRequestSchema
    .describe("One HTTPS request that uses workspace environment variables, written as $NAME where each value belongs.")
}).strict();

const gitInput = z.object({
  git: gitOperationSchema.describe("One authenticated git clone or push of a GitHub repository in the sandbox.")
}).strict();

const BATCH_LIMIT = 10;
const BATCH_CONCURRENCY = 3;

const batchInput = z.object({
  operations: z.array(z.object({
    connection: z.string().min(1).max(256),
    tool: z.string().min(1).max(256),
    arguments: z.record(z.string(), z.unknown())
  }).strict()).min(1).max(BATCH_LIMIT)
    .describe(`Up to ${BATCH_LIMIT} independent read operations, each with the exact connection, tool and arguments the catalog gave. They run together, every one is checked against the live catalog, anything not marked read-only is refused before dispatch, and a read that a saved rule asks about is refused instead of parked; call that one on its own.`)
}).strict().superRefine((input, ctx) => {
  input.operations.forEach((operation, index) => {
    if (!runOperationArgumentsFit(operation.arguments)) {
      ctx.addIssue({ code: "custom", path: ["operations", index, "arguments"], message: runOperationArgumentsProblem(operation.arguments) });
    }
  });
});

const inputSchema = z.union([codeInput, operationInput, batchInput, contractInput, catalogInput, requestInput, gitInput]);
type RunInput = z.infer<typeof inputSchema>;

function isEnvRequest(input: unknown): input is z.infer<typeof requestInput> {
  return typeof input === "object" && input !== null && "request" in input;
}

function isGitOperation(input: unknown): input is z.infer<typeof gitInput> {
  return typeof input === "object" && input !== null && "git" in input;
}

/**
 * Whose variables this turn may use: the organization's, and the speaking
 * person's own. An unattended run has no person, so only the organization's.
 */
function envVariableScope(caller: OrgCaller, unattended: boolean): EnvVariableRuntimeScope {
  return { orgId: caller.orgId, memberId: !unattended && caller.principalType === "user" ? memberId(caller) : null };
}

/**
 * Sends one request with environment variables. A write has already been
 * approved by a person through this tool's approval card; an unattended run
 * may only read, because nobody is there to approve a change.
 */
async function runEnvRequest(
  ctx: OrgScopedContext & { abortSignal?: AbortSignal },
  request: EnvRequest,
  unattended: boolean,
  call: { sessionId: string; callId: string }
) {
  const write = envRequestIsWrite(request);
  if (unattended && write) {
    return notStartedFailure("an unattended agent cannot send a change with environment variables, because nobody is there to approve it.");
  }
  // A change is bound to the tool call that was approved. A retry of that call
  // after a crash finds it claimed and never sends the change a second time.
  if (write) {
    let claim: Awaited<ReturnType<typeof claimEnvRequestSend>>;
    try {
      claim = await withOrgScope(ctx, (caller) => claimEnvRequestSend(caller.orgId, call.sessionId, call.callId));
    } catch (cause) {
      console.error("environment variable request could not be claimed", cause instanceof Error ? cause.name : "unknown");
      return { failed: true, output: "the request could not start. Nothing was sent." };
    }
    if (claim === "already_claimed") {
      return { failed: true, output: "An earlier attempt of this same request may already have reached the service, so it was not sent again. Check the service's current state before asking again." };
    }
    if (claim === "untracked") return notStartedFailure("the approval for this change is missing or has expired, so it was not sent. Ask again.");
  }
  let result: Awaited<ReturnType<typeof sendEnvRequest>>;
  try {
    result = await withOrgScope(ctx, (caller) => sendEnvRequest(envVariableScope(caller, unattended), request, { signal: ctx.abortSignal }));
  } catch (cause) {
    console.error("environment variable request could not start", cause instanceof Error ? cause.name : "unknown");
    if (write) await withOrgScope(ctx, (caller) => settleEnvRequestSend(caller.orgId, call.sessionId, call.callId, false)).catch(() => undefined);
    return { failed: true, output: "the request could not start. Nothing was sent." };
  }
  // Refused before it left: release the claim. Anything that went out, or may have, stays claimed.
  if (write) {
    const left = result.ok || result.uncertain === true;
    await withOrgScope(ctx, (caller) => settleEnvRequestSend(caller.orgId, call.sessionId, call.callId, left)).catch(() => undefined);
  }
  if (!result.ok) {
    if (result.uncertain && write) {
      return { failed: true, output: `The request may have reached the service: ${result.message} Check its current state before sending it again.` };
    }
    return unattended ? harmlessFailure(result.message) : { failed: true, output: `The request was not sent: ${result.message}` };
  }
  return {
    status: result.status,
    contentType: result.contentType,
    body: result.body,
    variables: result.variables,
    ...(result.status >= 400 ? { note: "The service answered with an error status. Read its body before trying anything else." } : {})
  };
}

function isOperation(input: RunInput): input is z.infer<typeof operationInput> {
  return "arguments" in input;
}

function isBatch(input: RunInput): input is z.infer<typeof batchInput> {
  return "operations" in input;
}

function isContractLookup(input: RunInput): input is z.infer<typeof contractInput> {
  return "connection" in input && !("arguments" in input);
}

function isCatalogLookup(input: RunInput): input is z.infer<typeof catalogInput> {
  return "query" in input;
}

function catalogInputSchema(value: unknown): unknown | null {
  const encoded = JSON.stringify(value);
  return encoded !== undefined && encoded.length <= MAX_CONTRACT_INPUT_SCHEMA_JSON_CHARACTERS ? value : null;
}

async function catalogOperations(
  ctx: Parameters<typeof executorInventory>[0],
  services: readonly ExecutorIntegration[],
  query: string,
  scoped: boolean,
  offset = 0
) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/u))];
  const matches = (text: string, term: string) => term.length < 3
    ? text.split(/[^a-z0-9]+/u).includes(term) : text.includes(term);
  const integrations = services
    .filter(item => item.connections.some(connection => connection.invocationEnabled !== false))
    .sort((left, right) => left.slug.localeCompare(right.slug));
  const selections = integrations.flatMap(integration => integration.connections
    .filter(connection => connection.invocationEnabled !== false)
    .sort((left, right) => `${left.owner}.${left.name}`.localeCompare(`${right.owner}.${right.name}`))
    .flatMap(connection => connection.owner === "org" || connection.owner === "user"
      ? [{ integration, connection: { ...connection, owner: connection.owner as "org" | "user" } }] : []));
  const catalogs: { integration: typeof integrations[number]; connection: typeof selections[number]["connection"]; tools: ExecutorIntegrationTool[]; targetResources: string[] }[] = [];
  const unavailable: string[] = [];
  // Account-bound schemas can differ even for the same connector operation.
  // Never copy the default profile's contract onto another connection.
  for (let offset = 0; offset < selections.length; offset += CATALOG_CONCURRENCY) {
    const batch = selections.slice(offset, offset + CATALOG_CONCURRENCY);
    const results = await Promise.all(batch.map(async ({ integration, connection }) => {
      try {
        const catalog = await executorIntegrationTools(ctx, integration.slug, {
          owner: connection.owner, connection: connection.name
        });
        return { integration, connection, tools: catalog.status === "ready" ? catalog.tools : null,
          targetResources: catalog.status === "ready" ? catalog.targetResources ?? [] : [] };
      } catch {
        return { integration, connection, tools: null, targetResources: [] };
      }
    }));
    for (const result of results) {
      if (result.tools === null) {
        if (!unavailable.includes(result.integration.slug)) unavailable.push(result.integration.slug);
      } else {
        catalogs.push({ integration: result.integration, connection: result.connection, tools: result.tools, targetResources: result.targetResources });
      }
    }
  }
  type Operation = {
    connection: string;
    tool: string;
    description: string | null;
    effect: "read" | "write_or_unknown";
    inputSchema: unknown | null;
    discoveryMatch?: "single_tool_entry";
    targetResources?: string[];
  };
  const ranked: { operation: Operation; score: number }[] = [];
  const entryPoints: Operation[] = [];
  let availableOperationCount = 0;
  for (const catalog of catalogs) {
    const connection = catalog.connection;
    const tools = catalog.tools.map(modelSafeExecutorContract)
      .filter(tool => !tool.accounts?.length || tool.accounts.some(account =>
        account.owner === connection.owner && account.connection === connection.name))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const tool of tools) {
      const account = tool.accounts?.find(candidate =>
        candidate.owner === connection.owner && candidate.connection === connection.name);
      if ((tool.accounts?.length ?? 0) > 0 && account === undefined) continue;
      const candidate = {
        connection: `${catalog.integration.slug}.${connection.owner}.${connection.name}`,
        tool: tool.name,
        description: tool.description,
        effect: (account?.readOnly ?? tool.readOnly) === true && (account?.destructive ?? tool.destructive) !== true
          ? "read" as const : "write_or_unknown" as const,
        // Whether this account's saved or default rule asks or blocks, so an
        // agent being set up can say a run will wait for approval here.
        ...permissionNote(tool.permissions?.find(rule => rule.owner === connection.owner && rule.connection === connection.name)?.action),
        inputSchema: catalogInputSchema(tool.inputSchema),
        ...(catalog.targetResources.length ? { targetResources: catalog.targetResources } : {})
      };
      availableOperationCount += 1;
      // A scoped search may describe a task hidden behind a generic CLI or
      // dispatcher. Offer the account's sole live entry point without claiming
      // it matches the task or changing its effect. Never select an account.
      if (scoped && integrations.length === 1 && tools.length === 1) {
        entryPoints.push({ ...candidate, discoveryMatch: "single_tool_entry" });
      }
      const name = candidate.tool.toLowerCase();
      const description = (candidate.description ?? "").toLowerCase();
      const service = `${candidate.connection} ${catalog.integration.label ?? ""}`.toLowerCase();
      // A capability question may name several different operations. Rank
      // partial matches rather than requiring one tool to do all of them.
      const score = terms.reduce((total, term) => total
        + (matches(name, term) ? 3 : 0)
        + (matches(description, term) ? 2 : 0)
        + (matches(service, term) ? 1 : 0), 0);
      if (score === 0) continue;
      ranked.push({ operation: candidate, score });
    }
  }
  ranked.sort((left, right) => right.score - left.score
    || left.operation.connection.localeCompare(right.operation.connection)
    || left.operation.tool.localeCompare(right.operation.tool));
  const candidates = ranked.length === 0 ? entryPoints : ranked.map(item => item.operation);
  const operations: Operation[] = [];
  let pageCharacters = 2;
  for (const operation of candidates.slice(offset, offset + CATALOG_PAGE_SIZE)) {
    const characters = JSON.stringify(operation).length + 1;
    if (operations.length > 0 && pageCharacters + characters > MAX_CATALOG_PAGE_JSON_CHARACTERS) break;
    operations.push(operation);
    pageCharacters += characters;
  }
  const nextOffset = offset + operations.length < candidates.length ? offset + operations.length : null;
  return { operations, unavailable, availableOperationCount, matchingOperationCount: candidates.length, nextOffset };
}

function connectionParts(connection: string): { integration: string; owner: "org" | "user"; name: string } | null {
  const [integration = "", owner, ...names] = connection.split(".");
  const name = names.join(".");
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(integration) || (owner !== "org" && owner !== "user")
    || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/u.test(name)) return null;
  return { integration, owner, name };
}

async function operationContract(
  ctx: Parameters<typeof executorInventory>[0],
  input: z.infer<typeof contractInput>
) {
  const selected = connectionParts(input.connection);
  if (selected === null) return harmlessFailure("the connector operation path is invalid");
  const failure = async (message: string, code: string) => {
    const failed = harmlessFailure(isAutomationPrincipal(ctx.session.auth.current) && dependencyNeedsOwner(code) ? automationPluginSetupMessage(input.connection, message) : message);
    return { ...failed, actionFailure: { ...failed.actionFailure, dependencyFailureCode: code, ...(dependencyNeedsOwner(code) ? { dependencyNeedsOwner: true } : {}) } };
  };
  try {
    const inventory = await executorInventory(ctx, { includeTools: false });
    const connected = inventory.status === "ready" && inventory.integrations.some(integration =>
      integration.slug === selected.integration && integration.connections.some(connection =>
        connection.owner === selected.owner && connection.name === selected.name && connection.invocationEnabled !== false));
    if (!connected) return failure("The required plugin is unavailable. Restore its original connection before resuming.", inventory.status === "ready" ? "connection_missing" : inventory.status === "failed" ? inventory.failure?.code ?? "temporarily_unavailable" : "definition_missing");
    const catalog = await executorIntegrationTools(ctx, selected.integration, {
      owner: selected.owner,
      connection: selected.name,
      tool: input.tool
    });
    if (catalog.status !== "ready") return failure("the live operation contract could not be read", catalog.status === "failed" ? catalog.failure?.code ?? "temporarily_unavailable" : "definition_missing");
    const tool = catalog.tools.find(candidate => candidate.name === input.tool);
    if (!tool) return failure("The required plugin operation is unavailable. Check its configuration and permissions.", "operation_unavailable");
    const safe = modelSafeExecutorContract(tool);
    const encoded = JSON.stringify(safe.inputSchema);
    if (encoded === undefined || encoded.length > MAX_CONTRACT_INPUT_SCHEMA_JSON_CHARACTERS) {
      return harmlessFailure("the live operation contract is too large to use safely");
    }
    return {
      operation: {
        connection: input.connection,
        tool: safe.name,
        description: safe.description,
        effect: safe.readOnly === true && safe.destructive !== true ? "read" as const : "write_or_unknown" as const,
        inputSchema: safe.inputSchema,
        ...(catalog.targetResources?.length ? { targetResources: catalog.targetResources } : {})
      },
      instruction: "Use this connection and tool only with the fixed run arguments form. For TypeScript code, discover and use Executor's exact tools.search path."
    };
  } catch (cause) {
    console.error("connected-service contract lookup failed", cause);
    return failure("the live operation contract could not be read", "temporarily_unavailable");
  }
}

function notStartedFailure(message: string) {
  return {
    failed: true,
    output: `The connected-service operation did not start: ${message} Correct the operation using the live catalog and continue the task.`,
    actionFailure: { version: 1 as const, outcome: "not_started" as const }
  };
}

/** Executor's message when a result is larger than a call may return. */
const OUTPUT_LIMIT = /exceeds the output limit/iu;

function harmlessFailure(message: string) {
  // An oversized answer is not a dead end: the same read asked more narrowly
  // returns, so the agent is told how instead of giving up on the task.
  const tooLarge = OUTPUT_LIMIT.test(message)
    ? " The answer was too large to return. Ask for less and read again now: request fewer results per page and page through them, turn off verbose or full-body options, or call the tool from run code and return only the fields you need."
    : "";
  return {
    failed: true,
    output: `Read or tool discovery failed: ${message}${tooLarge} This operation cannot change provider state. Correct it using the live catalog and continue the original task. Retry transient read failures with the same read operation, respecting runtime delay and retry limits. A failed read supplies neither current values nor evidence that a resource is absent. Never substitute a mutation for a read, or perform a write that depends on unread state. Do not repeat earlier successful actions.`,
    actionFailure: { version: 2 as const, outcome: "side_effect_free" as const }
  };
}

/**
 * Only runtime-confirmed keyed writes may be asked again after a lost answer.
 * Missing evidence, legacy results and keyless writes remain uncertain.
 */
function unconfirmedWriteFailure(message: string, retrySafe = false, composed = false) {
  if (!retrySafe) return {
    failed: true,
    output: `The connected-service write has no confirmed outcome: ${message} Inspect provider state using read-only operations. Do not resend the write, change its inputs to retry it, or repeat completed work. If the outcome cannot be established, report the unresolved action.`,
    actionFailure: { version: 2 as const, outcome: "outcome_unknown" as const }
  };
  return {
    failed: true,
    output: `The connected-service write did not return a confirmed result: ${message} ` + (composed
      ? "Earlier calls in this program may have completed. Retry only the failed provider operation with exactly the same arguments, or verify its current state. Do not rerun completed work or replay the whole program with changed inputs."
      : "The provider deduplicates this exact call, so call this tool again now with exactly the same arguments to get its outcome. Do not change them."),
    actionFailure: { version: 2 as const, outcome: "retry_safe" as const }
  };
}

/**
 * One door to every integration this workspace has connected.
 *
 * The point of a single tool is that the prompt does not grow with the
 * customer's integrations: what exists is discovered inside the code, at call
 * time, from the executor's own catalog. The arguments name no workspace, no
 * connection and no credential. Which executor answers, and which of its tools
 * that answer allows, is decided from the org this turn is already pinned to.
 *
 * Embedded saved ask rules pause for a bound approval card after account
 * ownership is verified. Legacy confirmations fail without a user prompt.
 * Authentication and missing input stay in the secure connection flow.
 */
export default defineTool({
  description: [
    "Reach this workspace's connected services. Start with `query` and `integration` when the service is known, then call a returned operation with `connection`, `tool`, and `arguments`. Use `operations` to batch independent authorized reads; use code when processing results or composing calls needs it. Calculate independent arithmetic directly, or use bash for local computation and file work. The workspace's credentials are attached outside the sandbox, so never ask anyone for a key.",
    "Use discovered operation, command and skill identifiers exactly as returned, including their namespace, unless the returned contract explicitly requires a conversion. For a command interface, use its advertised grammar; if a required verb or loading syntax is missing, request focused help for that missing grammar instead of guessing verbs. Once the required contract is present, execute it; do not request general help or repeat schema discovery without a specific missing field or error.",
    "For an API that a workspace environment variable unlocks, use `request` with url, method, headers and body, writing the variable as $NAME in a header, or as the whole value of one query parameter (never the path or body), e.g. headers { \"Authorization\": \"Bearer $OPENAI_API_KEY\" }. The runtime attaches the value outside the sandbox, only for that variable's allowed host, and removes it from the answer, so you never see it. Workspace info for integrations lists the variables and their hosts. GET and HEAD run at once; any other method shows the person an approval card first. Never print, guess or ask for a value, and never use `request` without a variable.",
    "Where the repository rule allows it, `git` op clone clones a GitHub repository with the workspace's GitHub connection, and op push sends a checkout's current commit to a branch once the person approves. Clone a public repository, and run other git commands, in bash.",
    "In an agent, a configured destination is runtime-owned delivery, not connected-service work. Never search for or call that destination here; return the canonical result in finalOutput and let the runtime deliver it.",
    `For several independent reads, such as fetching many files, issues or records whose arguments you already know, send them together as \`operations\` (up to ${BATCH_LIMIT}) in one call instead of one call each. The result lists each operation's outcome in order. Only operations the live catalog marks read-only run; a write or an unknown-effect operation is refused and must be called on its own. A batched read does not produce verification evidence for an uncertain write; verify a write with a single fixed read.`,
    "Query returns live descriptions and input schemas with credential and sample-value redaction. Use them directly; no separate describe or help call is required, so reuse that answer. Request exact `connection` and `tool` without `arguments` only for missing contracts or schema/account errors; request focused help only for missing command grammar.",
    `To send a file you already wrote in the sandbox, such as a file pushed to GitHub, put {"${SANDBOX_FILE_KEY}": "<path>"} where the argument expects the file's text. Do not type the file's contents into arguments again.`,
    "For a pasted Slack message link or Slack workspace history from Puffle chat, load the slack_search skill and use this tool's connected Slack account. Slack @Puffle history questions use Slack Real-time Search directly and do not enter an Eve turn. `memory thread` reads only the current verified Slack thread, and `memory search` searches Puffle's retained conversations rather than Slack.",
    "For a canvas shared in the current verified public Slack channel, use slack_canvas through the native bot connection. For a canvas requested in Puffle chat, discover the read-only canvas operation with integration slack and use the requesting person's own connected account. Retrieve the actual content before answering.",
    "`query` returns a logical connection and tool for the fixed `connection`, `tool`, `arguments` form. Those identifiers are not callable TypeScript paths. Prefer that fixed form for a single operation.",
    "Discover connected capabilities here before browser automation, including file uploads. Service names search matching saved plugins; account selection stays explicit.",
    "Use code for multi-step work; discover its callable path:",
    "  return await tools.search({ query: \"close a linear issue\", limit: 12 });",
    "Use the exact `items[].path` expression in a follow-up `code` call. A profile-bound v2 path includes `profiles` and its profile ID. Never build a `tools` path from a query result's logical connection or tool name. Describe the exact path if its arguments are unclear.",
    "When the service is known, go directly to `query` with `integration`; discovery resolves available accounts without a preliminary workspace info call. Inspect unrelated workspace categories only when the task needs them. Reuse an operation and its schema already returned in this conversation; rediscover after a schema/account error or an explicit account change. Search with a short operation name or a few task keywords. In code, scope tools.search to that app and reuse the exact callable path it returned. Combine independent authorized reads in one program with Promise.all in small batches of up to three. Filter and aggregate results in code and return only the data needed to answer. Keep dependent calls and writes sequential. If no suitable operation appears, inspect remaining matches using nextOffset or refine the query before concluding that the capability is unavailable. Use workspace connection_recovery for a missing or unhealthy connection, and consider a suitable authorized website route when the connected service cannot perform the task. Never use the browser to bypass a policy denial or repeat a write whose outcome is unknown.",
    "Results use the operation's own shape; MCP tools may return content blocks directly. Check explicit errors; missing ok alone does not mean failure. Return needed data; console.log is captured.",
    "Before reporting a connection missing, authentication pending, or credentials rejected, check its current account through workspace connection_recovery mode status. Earlier setup cards and failures can be stale after the person saves or replaces an account. Tool search and schema discovery do not test provider authentication. When asked to check a connection or retrieve its data, describe and execute a suitable minimal read on the selected live account; a successful empty result still confirms access. Never use a write, paid operation, or privileged administrative operation just to test authentication.",
    "Resolve every account and provider resource the task depends on from live results. With zero candidates report what is missing. With one candidate continue. With multiple candidates ask the person to choose, unless they explicitly requested a read across all available accounts or resources; then read each visible account and label its results. This applies generically to accounts, repositories, channels, calendars, drives, databases, folders, projects, documents, and equivalent provider objects. Durable work must keep the selected stable provider identifier and connection identity, never only a display name or a fresh runtime guess.",
    "For one operation, use the catalog's fixed connection, tool and arguments form to recover its exact approved operation across server requests. Executor enforces account ownership and saved permissions. Ordinary operations follow the workspace's default permission. If a result says parked, repeat the exact same run input once to display the saved rule's approval card and continue the same execution. Do not claim a policy blocked the operation when the result is parked, or ask for approval only in prose. A blocked or unauthorized operation fails with its concrete next action. Never change a permission rule to skip a card: the card is where the person chooses to allow once, always allow, or decline, and only their choice on it, or their explicit ask in this conversation, changes a rule through workspace connection_permission. A blocked tool is offered as the question its result describes; the rule changes only on Always allow. Do not send them to Plugins unless the result says nobody in this conversation can allow it. Provider sign-in and credential entry use workspace connection_connect.",
    "When a task needs an unconnected service, call workspace connection_connect to show the card. Use a card already returned by a tool; do not start another connection. The person authorizes on the card. Preserve refusals and denials. Default personal; workspace only when asked to share. Use GitHub's built-in flow.",
    "A missing catalog entry from connection_connect carries the `connection_setup` rules as setup; follow them. Otherwise, for a service with no built-in flow, load the built-in `connection_setup` skill first. Do not improvise registration from memory."
  ].join("\n"),
  inputSchema,
  async execute(input, ctx) {
    // eve 0.82 runs an approved call as its requester and names the approver
    // apart. Access recovery and approved operations are bound to the approver
    // the response policy above verified, as eve 0.67 ran the call, so this
    // one call keeps running as them.
    if (ctx.approval !== undefined) {
      const { getToken: _getToken, ...responder } = ctx.approval.responder;
      ctx = { ...ctx, session: { ...ctx.session, auth: { ...ctx.session.auth, current: responder } } };
    }
    if (typeof ctx.session.auth.current?.attributes?.accessRecoveryClosingRenewalCallId === "string") {
      return { output: ACCESS_RENEWAL_CLOSURE_NOTICE };
    }
    if (typeof ctx.session.auth.current?.attributes?.accessRecoveryRenewalCallId === "string" && "code" in input) {
      return { failed: true, output: "This access renewal must use the exact original connection, tool, and arguments. Do not run code or substitute another action." };
    }
    const unattended = isAutomationPrincipal(ctx.session.auth.current);
    if (isEnvRequest(input)) return runEnvRequest(ctx, input.request, unattended, { sessionId: ctx.session.id, callId: ctx.callId });
    if (isGitOperation(input)) {
      // Repository work stays off a chat computer that holds website logins.
      if (chatComputerCarriesLogins()) {
        return { failed: true, output: "git is unavailable here: this chat computer holds website logins, so repositories run only through skill run_repo or run_skill." };
      }
      if (unattended && input.git.op === "push") {
        return { failed: true, output: "Nothing was pushed: an unattended agent cannot push, because nobody is there to approve it." };
      }
      let result: Awaited<ReturnType<typeof runGitOperation>>;
      let requiredInstallationId: string | undefined;
      try { requiredInstallationId = await automationGitHubInstallation(ctx, input.git.repository); }
      catch (cause) { return { failed: true, output: cause instanceof Error ? cause.message : "The saved GitHub target could not be verified. Nothing was sent." }; }
      try {
        const sandbox = await ctx.getSandbox();
        result = await withOrgScope(ctx, (caller) => runGitOperation(sandbox, input.git, {
          orgId: caller.orgId,
          requiredInstallationId,
          member: caller.principalType === "user" ? caller.clerkUserId ?? null : null
        }, githubGitPushLedger(caller.orgId, ctx.session.id, ctx.callId)));
      } catch (cause) {
        // Raised before any credential reached the computer, so nothing was sent.
        console.error("github git operation could not start", cause instanceof Error ? cause.name : "unknown");
        return { failed: true, output: `git ${input.git.op} did not start: the computer or GitHub connection was unavailable. Nothing was sent; try again.` };
      }
      return result.ok ? result : { failed: true, output: `git ${input.git.op} failed: ${result.reason}${result.output ? `\n${result.output}` : ""}` };
    }
    if (isCatalogLookup(input)) {
      try {
        const inventory = await executorInventory(ctx, { includeTools: false });
        if (inventory.status === "ready") {
          const integrations = inventory.integrations.filter(service => !retiredGoogleIntegration(service.slug)
            && (!LEGACY_CATALOG_SLUGS.has(service.slug) || service.connections.length > 0));
          const services = new Map(CONNECTABLE_CATALOG_SERVICES.map(service => [service.slug, service]));
          for (const service of integrations) services.set(service.slug, service);
          const resolution = input.integration === undefined ? undefined
            : resolveCatalogIntegration([...services.values()], input.integration);
          const service = resolution?.status === "resolved" ? resolution.integration : undefined;
          const selected = resolution === undefined ? integrations : resolution.status === "resolved" ? [resolution.integration]
            : resolution.integrations.filter(item => item.connections.some(connection => connection.invocationEnabled !== false));
          const unresolved = resolution === undefined || resolution.status === "resolved" ? undefined : resolution;
          const choices = unresolved === undefined ? undefined
            : [...unresolved.integrations].sort((left, right) => left.slug.localeCompare(right.slug));
          const choiceOffset = input.integrationOffset ?? 0;
          const page = choices?.slice(choiceOffset, choiceOffset + CATALOG_PAGE_SIZE) ?? [];
          const integrationSelection = unresolved === undefined ? undefined : {
            status: unresolved.status,
            integrations: page.map(service => ({ slug: service.slug, label: service.label, hasSavedAccount: service.connections.length > 0 })),
            nextOffset: choiceOffset + page.length < unresolved.integrations.length ? choiceOffset + page.length : null
          };
          if (choices !== undefined && selected.length === 0) return {
            operations: [], nextOffset: null, integrationSelection,
            savedServices: savedCatalogServices(integrations),
            instruction: (choices.length === 0
              ? "No matching available service was found. Inspect savedServices or search without integration for connected capabilities, or use workspace connection_recovery for supported setup. This does not establish that an account is missing or that the capability is unsupported."
              : "These are supported service choices without a matching available account. hasSavedAccount reports a saved account, not verified provider access. Select the intended service by exact slug before connecting. Use integrationSelection.nextOffset as integrationOffset for more service choices. Do not silently switch accounts or use the browser because of this lookup.")
              + (choiceOffset >= choices.length && choices.length > 0 ? " This service-choice offset is past the last match. Repeat without integrationOffset to start from the first page." : ""),
            ...(input.offset === undefined ? {} : { paginationNotice: "offset pages operations only and was ignored while choosing a service. Use integrationOffset for service choices." })
          };
          if (service !== undefined && service.connections.length === 0) {
            const interactive = ctx.session.auth.current?.principalType === "user";
            const recovery = interactive ? connectionRecoveryDisplay({ connectionRecovery: {
              service: service.slug, scope: "personal", code: "connection_missing"
            } }) : undefined;
            return {
              operations: [], nextOffset: null,
              connectionUnavailable: { service: service.slug, reason: "connection_missing" },
              savedServices: savedCatalogServices(integrations),
              ...(input.integrationOffset === undefined ? {} : { paginationNotice: "integrationOffset pages service choices only and was ignored." }),
              ...(recovery === undefined ? {} : { connectionRecovery: recovery }),
              instruction: "If savedServices contains the intended service, search with its exact slug instead. " + (!interactive
                ? `No saved account is available for ${service.slug}. Report the missing connection to the run owner; a person must connect the intended account before this task can run. Do not retry this lookup or use browser automation to bypass the missing connection.`
                : recovery === undefined
                  ? "The service has no saved account, but its identifier cannot be represented by a chat connection card. Use workspace connection_recovery to inspect connection setup. Do not repeat this lookup expecting a card."
                  : ctx.session.auth.current?.authenticator?.startsWith("slack")
                    ? `No saved account is available for ${service.slug}. Call workspace connection_connect with integration ${service.slug}, purpose tools, and scope personal. Share the returned provider sign-in link in this Slack conversation. Do not request credentials in prose. Preserve refusals and permission denials. After connection, continue the original task.`
                    : `No saved account is available for ${service.slug}. Its connection card is ready in this chat. Point the person to that card. Do not start another connection, ask for a separate request to connect, send them to Plugins, or request credentials in prose. Preserve explicit refusals and permission denials. After connection, continue the original task.`)
            };
          }
          const catalog = await catalogOperations(ctx, selected, input.query, resolution !== undefined, input.offset);
          if (catalog.matchingOperationCount === 0 && catalog.unavailable.length > 0) {
            return harmlessFailure(`catalogs were temporarily unavailable for ${catalog.unavailable.slice(0, 8).join(", ")}`);
          }
          return {
            operations: catalog.operations,
            ...(integrationSelection === undefined ? {} : { integrationSelection }),
            ...(catalog.matchingOperationCount === 0 ? { savedServices: savedCatalogServices(integrations) } : {}),
            ...(catalog.matchingOperationCount === 0 ? {} : { matchingOperationCount: catalog.matchingOperationCount }),
            nextOffset: catalog.nextOffset,
            ...(input.integrationOffset === undefined || choices !== undefined ? {} : { paginationNotice: "integrationOffset pages service choices only and was ignored. Use offset for operations." }),
            ...(catalog.availableOperationCount === 0 ? {} : {
              instruction: "Discovery searches matching connected services without invoking operations. Keep the intended account explicit; never silently switch accounts. Each connection and tool pair is for run with connection, tool, and arguments. It is not a callable TypeScript path. For code, use the exact path returned by tools.search inside Executor; never construct one from these logical identifiers. Use the returned descriptions and input schemas directly. Do not fetch the same contract or general help again unless a required detail is missing or a schema/account error requires refreshing it."
              + (choices === undefined ? "" : " Service choices are informational; operations were searched across matching connected plugins. integrationSelection.nextOffset pages choices through integrationOffset; nextOffset pages operations through offset.")
              + (choices !== undefined && choiceOffset >= choices.length ? " This service-choice offset is past the last match. Repeat without integrationOffset to see choices; operation pagination is independent." : "")
              + (catalog.matchingOperationCount === 0 ? " No operation matched these search terms, but connected-service operations are available. Search with the service name or a shorter operation name before reporting a capability missing." : "")
              + (catalog.operations.length === 0 && catalog.matchingOperationCount > 0 ? ` This offset is past the last of ${catalog.matchingOperationCount} matching operations. Repeat the query without offset to start from the first page.` : "")
              + (catalog.operations.some(operation => operation.discoveryMatch === "single_tool_entry") ? " No keyword matched. These are the selected service accounts’ sole live entry points, not confirmed task matches. Check their descriptions and schemas for the requested task; resolve account ambiguity before calling. Their effects and permissions are unchanged." : "")
              + (catalog.nextOffset === null ? "" : " More operations match. Pass nextOffset as offset with the same query to read the next page, or narrow the query, before concluding that another operation is unavailable."),
            }),
            ...(catalog.unavailable.length === 0 ? {} : { unavailableIntegrations: catalog.unavailable.slice(0, 8) })
          };
        }
        const message = inventory.status === "failed" ? inventory.message : "this workspace has no connected services yet";
        return unattended ? harmlessFailure(message) : { failed: true, output: message };
      } catch (cause) {
        console.error("connected-service catalog lookup failed", cause);
        return unattended ? harmlessFailure("the live catalog could not be read") : { failed: true, output: "the live catalog could not be read." };
      }
    }

    if (isContractLookup(input)) return operationContract(ctx, input);

    if (isBatch(input)) return withExecutorOperationBatch(async () => {
      type BatchOutcome = { index: number; connection: string; tool: string; ok: boolean; result?: unknown; logs?: string[]; output?: string; connectionRecovery?: ConnectionRecoveryDisplay;
        actionFailure?: { version: 2; outcome: "side_effect_free"; actionCallId: string; connection: string; dependencyNeedsOwner?: true; dependencyFailureCode?: string } };
      const outcomes: BatchOutcome[] = [];
      await forEachConcurrent(input.operations, BATCH_CONCURRENCY, async (operation, index) => {
        // Each operation keeps its own ledger identity, derived from the call
        // and its position, so a retry of the batch replays finished reads.
        const callId = `${ctx.callId}:${index}`;
        // Every batched operation is a read, so every failure is side-effect
        // free; the dependency classification is the single path's, so an
        // owner-needed connection reaches the run guard the same way.
        const failedRead = (message: string, needsOwner = false, code?: string): BatchOutcome => {
          const connectionRecovery = connectionRecoveryForFailure(operation.connection, code);
          return {
            ...(connectionRecovery ? { connectionRecovery } : {}),
            index, connection: operation.connection, tool: operation.tool, ok: false,
            output: unattended && needsOwner ? automationPluginSetupMessage(operation.connection, message, connectionRecovery) : message,
            actionFailure: { version: 2, outcome: "side_effect_free", actionCallId: callId, connection: operation.connection,
              ...(code ? { dependencyFailureCode: code } : {}),
              ...(needsOwner ? { dependencyNeedsOwner: true as const } : {}) }
          };
        };
        let outcome: BatchOutcome;
        try {
          const run = await executeRunOperation(ctx, operation, callId, {
            requireRead: true,
            resolveArguments: args => resolveSandboxFileArguments(args, () => ctx.getSandbox())
          });
          const dependencyCode = operationDependencyFailure(run);
          if (run.status === "not_started") outcome = failedRead(run.message, dependencyNeedsOwner(dependencyCode), dependencyCode);
          else if (run.status === "runtime_failed") outcome = failedRead("the executor call could not finish", dependencyNeedsOwner(dependencyCode), dependencyCode);
          else if (dependencyNeedsOwner(dependencyCode)) outcome = failedRead(run.run.status === "failed" ? run.run.message : "the connection needs its owner", true, dependencyCode);
          else if (run.run.status === "completed") {
            // A completed program can still carry the provider's rejection,
            // exactly as the single-operation path reads it.
            const structured = run.run.connectedServiceFailures ?? [];
            const candidates = structured.length === 0
              ? [connectedServiceFailureDetails(run.run.result), connectedServiceFailureDetailsInLogs(run.run.logs)]
              : structured;
            const rejection = candidates.find(candidate => candidate?.outcome === "outcome_unknown") ?? candidates.find(candidate => candidate != null) ?? null;
            outcome = rejection === null
              ? { index, connection: operation.connection, tool: operation.tool, ok: true, result: run.run.result,
                ...(run.run.logs.length === 0 ? {} : { logs: run.run.logs }) }
              : failedRead(rejection.message);
          } else if (run.run.status === "needs_approval" || run.run.status === "interrupted") {
            // Batched reads decline a rule that asks before anything parks,
            // so nothing waits here; this is the defensive wording only.
            outcome = failedRead("this read needs a person's approval or stopped part-way; call it on its own");
          } else {
            outcome = failedRead(run.run.status === "not_configured" ? "this workspace has no connected services yet" : run.run.message);
          }
        } catch (cause) {
          console.error("batched run operation failed before the executor answered", cause);
          outcome = failedRead("the read could not start. Nothing was sent to the connected service.");
        }
        outcomes[index] = outcome;
      });
      const failed = outcomes.filter(outcome => !outcome.ok);
      recordExecutorBatchOutcome(outcomes);
      const needsOwner = failed.some(outcome => outcome.actionFailure?.dependencyNeedsOwner === true);
      // A batch with any failed read is a failed call with the single path's
      // failure shape on top, so the automation run guard classifies it the
      // same way; the successful reads stay in `results` for the model.
      return {
        batch: { total: outcomes.length, completed: outcomes.length - failed.length, failed: failed.length },
        results: outcomes,
        connectionRecoveries: failed.flatMap(outcome => outcome.connectionRecovery ? [outcome.connectionRecovery] : []),
        ...(failed.length === 0 ? {} : {
          failed: true,
          output: `${failed.length} of ${outcomes.length} reads failed; none changed provider state. ${failed.map(outcome => `#${outcome.index} ${outcome.tool}: ${outcome.output ?? "failed"}`).join(" ").slice(0, 1_500)} The successful reads are in results. Correct the failed operations using the live catalog and continue the task.`,
          actionFailure: { version: 2 as const, outcome: "side_effect_free" as const, ...(needsOwner ? { dependencyNeedsOwner: true as const } : {}) }
        })
      };
    });

    let effect: "read" | "write" | undefined;
    let operationConnection: string | undefined;
    let operationRecovery: ConnectionRecoveryDisplay | undefined;
    let operationFingerprint: string | undefined;
    let run;
    if (isOperation(input)) {
      operationConnection = input.connection;
      operationFingerprint = automationOperationFingerprint(input);
      const operation = await executeRunOperation(ctx, input, ctx.callId, {
        operationFingerprint,
        resolveArguments: args => resolveSandboxFileArguments(args, () => ctx.getSandbox())
      });
      const code = operationDependencyFailure(operation);
      const connectionRecovery = connectionRecoveryForFailure(input.connection, code);
      operationRecovery = connectionRecovery;
      const recoveryDisplay = connectionRecovery ? { connectionRecovery } : {};
      if (unattended && operation.status === "attempted" && code !== "approval_pending" && dependencyNeedsOwner(code)) {
        const message = automationPluginSetupMessage(input.connection, undefined, connectionRecovery);
        const failed = operation.effect === "read" ? harmlessFailure(message) : notStartedFailure(message);
        return { ...failed, ...recoveryDisplay, actionFailure: { ...failed.actionFailure, dependencyNeedsOwner: true, dependencyFailureCode: code } };
      }
      if (operation.status === "not_started") {
        if (!unattended) return { failed: true, output: operation.message, ...recoveryDisplay };
        const failure = notStartedFailure(dependencyNeedsOwner(operation.dependencyFailureCode) ? automationPluginSetupMessage(input.connection, operation.message, connectionRecovery) : operation.message);
        return { ...failure, ...recoveryDisplay, actionFailure: { ...failure.actionFailure,
          operationKey: automationOperationFingerprint({ connection: input.connection, tool: input.tool, arguments: {} }),
          ...(operation.dependencyFailureCode ? { dependencyFailureCode: operation.dependencyFailureCode } : {}),
          ...(dependencyNeedsOwner(operation.dependencyFailureCode) ? { dependencyNeedsOwner: true } : {}) } };
      }
      effect = operation.effect;
      if (operation.status === "runtime_failed") {
        return effect === "read"
          ? harmlessFailure("the executor call could not finish")
          : unconfirmedWriteFailure("the executor call could not finish");
      }
      run = operation.run;
    } else {
      try {
        run = await runExecutorCode(ctx, input.code, ctx.callId);
        if (unattended) {
          effect = run.operationEffect ?? "write";
          operationConnection = run.readConnection;
          if (operationConnection !== undefined) operationFingerprint = automationOperationFingerprint({
            connection: operationConnection, tool: "program", arguments: { code: input.code }
          });
        }
      } catch (cause) {
        // Anything thrown here is ours, not the connected service's: the control
        // plane, the ledger, that customer's database. Its text names our
        // deployment, so the model is told the fact and the operator reads the
        // rest from the logs.
        console.error("run tool failed before the executor answered", cause);
        if (unattended) return unconfirmedWriteFailure("the runtime could not confirm the program's outcome", false, true);
        return { failed: true, output: "the run could not start. Nothing was sent to the connected service." };
      }
    }

    if (run.status === "completed") {
      const structuredFailures = run.connectedServiceFailures ?? [];
      // Result/log text cannot identify which call a receipt belongs to. Keep
      // that evidence unknown even when its message matches a safe receipt. A
      // runtime-authored structured receipt is authoritative when one exists.
      const legacyFailures = structuredFailures.length === 0
        ? [connectedServiceFailureDetails(run.result), connectedServiceFailureDetailsInLogs(run.logs)]
        : [];
      const failures = structuredFailures.length === 0 ? legacyFailures : structuredFailures;
      const failure = failures.find(candidate => candidate?.outcome === "outcome_unknown") ?? failures[0];
      if (unattended && failure != null) {
        if (effect === "read") return harmlessFailure(failure.message);
        return failure.outcome === "not_started" ? notStartedFailure(failure.message) : unconfirmedWriteFailure(failure.message, run.retrySafe === true, "code" in input);
      }
      return {
        ...(unattended && effect !== undefined && operationConnection !== undefined && operationFingerprint !== undefined ? {
          operation: {
            version: 1,
            kind: "provider_operation",
            effect,
            callId: ctx.callId,
            connection: operationConnection,
            operationFingerprint,
            ...(isOperation(input) ? { operationKey: automationOperationFingerprint({ connection: input.connection, tool: input.tool, arguments: {} }) } : {})
          }
        } : {}),
        ...(run.activity === undefined ? {} : { activity: run.activity }),
        ...(run.activities === undefined ? {} : { activities: run.activities }),
        ...(unattended && effect === "read" && operationConnection !== undefined ? {
          verification: { version: 2, kind: "provider_read", callId: ctx.callId, connection: operationConnection }
        } : {}),
        result: run.result,
        ...(run.logs.length === 0 ? {} : { logs: run.logs })
      };
    }
    if (run.status === "not_configured") {
      const message = "this workspace has no connected services yet. Someone with access can connect one, and then this tool can reach it.";
      return unattended ? notStartedFailure(message) : { failed: true, output: message };
    }
    if (run.status === "needs_approval") {
      if (unattended) {
        return {
          parked: true,
          accessWait: { version: 1, kind: "provider_permission", callId: ctx.callId },
          output: run.continuing === true
            ? "The approval was accepted and the program continued. A different call now needs a new permission card. Call run again with exactly the same input now to display that card. Do not sleep, wait, or end the turn before displaying it. The runtime resumes the parked program; do not repeat completed work."
            : "The exact operation has not started and is waiting for its owner's approval. Call this tool again with exactly the same input now to display the permission card. Do not return a failed agent result or repeat completed work."
        };
      }
      // Not a failure: the run is parked mid-way and waiting to be continued.
      // Saying so as a failure is what has the model report it to the person and
      // stop, when the one thing that puts a question in front of them is this
      // same call made again.
      return {
        parked: true,
        output: run.continuing === true
          ? "that answer went through and the run carried on, and a further call in the same input needs them too. This is a new question, not the one they just answered: that card is gone, and nothing is in front of them until this tool is called again with exactly the same input. So call it again now, in this same turn, and keep doing that however many times it parks. Ending your turn here leaves the whole thing unfinished with nothing for them to click."
          : "one call in that input needs a person to approve it, and nothing after it has run. Nothing is in front of them yet: this tool called again with exactly the same input, in this same turn, is what asks them, and the answer continues the run from that line. So say in one line what it will do and call it again now. Do not end your turn asking in words for a card to be approved, and never point back at an earlier card of yours: that one is already answered and gone."
      };
    }
    if (run.status === "interrupted") {
      // Most often the program that was waiting for approval was lost when
      // Puffle restarted. A read changes nothing, so asking again is safe and is
      // the only way the run can still finish.
      if (unattended && effect === "read") return harmlessFailure("the read stopped before it returned, usually because the program waiting for approval was lost when Puffle restarted. Nothing was changed. Do not end the run or ask the owner to rerun it: call this tool again now with exactly the same input. If the read needs approval, that shows the owner a new card.");
      if (unattended && effect === "write") return unconfirmedWriteFailure("the earlier attempt stopped before it could be confirmed, usually because Puffle restarted while the program waited for approval and the paused program was lost. The connection and its approval need no change", run.retrySafe === true, "code" in input);
      return { failed: true, output: "an earlier attempt at exactly this code stopped part-way, so it was not repeated. Some of its calls may already have happened: check the current state before doing any of it again." };
    }
    if (unattended && effect === "read") return harmlessFailure(run.message);
    if (unattended && effect === "write") {
      const failed = run.failure?.code !== undefined && run.failure.code !== "outcome_unknown"
        ? notStartedFailure(run.message)
        : unconfirmedWriteFailure(run.message, run.retrySafe === true, "code" in input);
      return {
        ...failed,
        ...(run.failure === undefined ? {} : {
        failure: run.failure,
        retryable: run.failure.retryable,
        recovery: connectionRecoveryAdvice(run.failure.code)
        })
      };
    }
    return { failed: true, output: run.message,
      ...(operationRecovery ? { connectionRecovery: operationRecovery } : {}),
      ...(run.failure ? { failure: run.failure, retryable: run.failure.retryable,
        recovery: connectionRecoveryAdvice(run.failure.code) } : {}) };
  },
  approval: {
    /**
     * Approval is asked for on the second attempt, not the first, because only
     * the customer's own rules know which call in the code needs a person.
     * The park is recorded in that customer's database, so the question
     * outlives the process that asked it.
     */
    request: async (ctx) => {
      if (typeof ctx !== "object" || ctx === null) return "not-applicable";
      // A write with environment variables always asks first, and fails closed:
      // anything that cannot be checked is refused rather than sent unasked.
      // It is decided before the recovery shortcuts below, which apply to
      // connected-service code only and must never wave such a write through.
      if (isEnvRequest(ctx.toolInput)) {
        const request = ctx.toolInput.request as EnvRequest;
        if (!envRequestIsWrite(request)) return "not-applicable";
        if (ctx.session.auth.current?.principalType !== "user" || isAutomationPrincipal(ctx.session.auth.current)) {
          return { type: "denied", reason: "an unattended run cannot send a change with environment variables." };
        }
        try {
          const plan = await withOrgScope(ctx, async (caller) => {
            const planned = await planEnvRequest(envVariableScope(caller, false), request);
            if (planned.ok) await recordEnvRequestApproval(caller.orgId, memberId(caller), ctx.session.id, ctx.callId, planned);
            return planned;
          });
          return plan.ok ? "user-approval" : { type: "denied", reason: plan.message };
        } catch {
          return { type: "denied", reason: "the request could not be checked, so it was not sent." };
        }
      }
      // A clone only reads. A push changes the repository, so the person sees it first.
      if (isGitOperation(ctx.toolInput)) {
        if (ctx.toolInput.git.op !== "push") return "not-applicable";
        if (ctx.session.auth.current?.principalType !== "user" || isAutomationPrincipal(ctx.session.auth.current)) {
          return { type: "denied", reason: "an unattended run cannot push." };
        }
        return "user-approval";
      }
      if (typeof ctx.session?.auth?.current?.attributes?.accessRecoveryClosingRenewalCallId === "string") return "not-applicable";
      if (typeof ctx.session?.auth?.current?.attributes?.accessRecoveryRenewalCallId === "string" && ctx.toolInput && "code" in ctx.toolInput) return "not-applicable";
      const code = ctx.toolInput !== null && ctx.toolInput !== undefined && "code" in ctx.toolInput
        ? ctx.toolInput.code
        : ctx.toolInput && isOperation(ctx.toolInput) ? ctx.toolInput : null;
      if (code === null) return "not-applicable";
      let pending: boolean;
      try {
        pending = await executorApprovalPending(ctx, code, {
          turnId: ctx.session.turn.id,
          sessionId: ctx.session.id,
          callId: ctx.callId
        });
      } catch {
        return "not-applicable";
      }
      if (!pending) return "not-applicable";
      if (ctx.session.auth.current?.principalType !== "user") {
        if (!ctx.toolInput || !(isOperation(ctx.toolInput) || "code" in ctx.toolInput) || !isAutomationPrincipal(ctx.session.auth.current)) {
          return { type: "denied", reason: "an unattended run cannot answer for a person." };
        }
        try {
          const { authorizeAutomationOwner } = await import("../lib/automation-run-auth.ts");
          await authorizeAutomationOwner(requireOrgCaller(ctx).orgId, ctx.session.auth.current);
        } catch {
          return { type: "denied", reason: "the agent owner's authorization is unavailable or expired." };
        }
      }
      return "user-approval";
    },
    /**
     * Only a verified person in this workspace can answer that question,
     * whether they approve or cancel it.
     */
    response: async (ctx) => {
      const responder = ctx.response.principal;
      const recovery = isAutomationPrincipal(responder)
        && typeof ctx.request.interactionId === "string"
        && responder.attributes?.accessRecoveryRequestId === ctx.request.interactionId;
      if (responder.principalType !== "user" && !recovery) {
        return { status: "rejected", reason: "only a signed-in person can approve this." };
      }
      const orgId = ctx.session.initiator?.attributes?.orgId;
      const answering = responder.attributes?.orgId;
      if (typeof orgId !== "string" || orgId !== answering) {
        return { status: "rejected", reason: "the approver is not in this workspace." };
      }
      // Cancel runs nothing. Before eve 0.69 it skipped this policy, and recovery
      // closes a card that is already declined or expired, so only the checks
      // above apply to it.
      if (ctx.response.decision === "deny") return { status: "allowed" };
      // Sending environment variables is the asking person's own decision: the
      // request can carry their personal variables, so only the member whose
      // turn asked may say yes. Anything that cannot be checked is refused.
      if (isEnvRequest(ctx.request.toolInput)) {
        // A recovering agent answers only for connected-service code, never for this.
        if (responder.principalType !== "user") return { status: "rejected", reason: "only a signed-in person can approve this." };
        if (typeof answering !== "string") return { status: "rejected", reason: "the approver's workspace is unknown." };
        const clerkUserId = responder.attributes?.clerkUserId;
        const responderMember = memberId({ principalId: responder.principalId, clerkUserId: typeof clerkUserId === "string" ? clerkUserId : undefined });
        const asker = await withOrgScope(serviceOrgContext(answering), () => envRequestApprovalMember(answering, ctx.session.id, ctx.request.callId))
          .catch(() => null);
        if (asker === null || asker !== responderMember) {
          return { status: "rejected", reason: "only the person who asked can approve sending their environment variables." };
        }
        return { status: "allowed" };
      }
      if (isGitOperation(ctx.request.toolInput)) {
        if (responder.principalType !== "user") return { status: "rejected", reason: "only a signed-in person can approve this." };
        return { status: "allowed" };
      }
      try {
        const { authorizeExecutorApprovalResponder } = await import("../lib/executor.ts");
        const allowed = await authorizeExecutorApprovalResponder({
          session: { id: ctx.session.id, turn: ctx.session.turn, auth: { current: responder } }
        }, { sessionId: ctx.session.id, callId: ctx.request.callId, requestId: ctx.request.interactionId });
        if (!allowed) return { status: "rejected", reason: "the approver is not authorized for this request." };
      } catch {
        return { status: "rejected", reason: "the request's current authorization could not be verified." };
      }
      return { status: "allowed" };
    }
  }
});
