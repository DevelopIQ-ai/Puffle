import { isProvenProviderRefusal, type ToolCallGuard, type ToolCallInvokeOptions } from "@puffle/executor";
import { automationConnectionIdentity, beginAutomationDefinitionConnectorRead, claimAutomationDefinitionConnectorWrite, recordAutomationDefinitionProviderRefusal, completeAutomationDefinitionConnectorRead, executorV2CredentialKey, getAutomationDefinitionRun, markSessionOwnerOnly, settleAutomationDefinitionConnectorWrite } from "@puffle/memory";
import { createHash, randomUUID } from "node:crypto";
import { fixedOutputPreview } from "./executor-output-preview.ts";
import { bindAutomationReportOperation, legacyAutomationReportOperation } from "./automation-report-send.ts";
import { automationLeaseProof, isAutomationPrincipal } from "./automation-run-auth.ts";
import { automationEmailBodyFingerprints, automationEmailRecipientMatches, automationEmailTargetFingerprint, automationOperationFingerprint, connectedServiceFailureDetails } from "./automation-run-guard.ts";
import type { ExecutorSendReference } from "./executor-runs.ts";
import { executorAccessCaller } from "./executor-access.ts";
import { v2FixedOperationPreflight } from "./executor-v2-connections.ts";
import { officialRegistration } from "./official-registrations.ts";
import { WEB_CHAT_ORIGIN } from "./chat-origin.ts";
import { executorSchemaArgumentMisfits, executorSchemaUsable } from "./executor-schema-validation.ts";
import type { ConnectionFailure } from "./connection-recovery-policy.ts";
import { idempotencyParameter, operationIdempotencyKey, withIdempotencyKey } from "./operation-idempotency.ts";
import { withOrgScope, type OrgScopedContext } from "./org.ts";
import { SandboxFilePlaceholderUnknown, sandboxFileExpansion, type SandboxFileExpansion } from "./run-sandbox-files.ts";
import { automationConnectionTarget, verifyAutomationConnectionTarget } from "./automation-dependencies.ts";
import { automationConnectionTargets } from "@puffle/memory";

export interface InvocationReference {
  reportDeliveryKey?: string;
  connection: string;
  tool: string;
  arguments: Record<string, unknown>;
}

function reportDispatchFingerprint(reference: InvocationReference): string {
  return createHash("sha256").update(JSON.stringify([reference.reportDeliveryKey, reference.connection, reference.tool])).digest("hex");
}

// Returning between small page batches lets Eve retain the count and cursor.
// A long read loop can hit the program deadline before returning either.
export const AUTOMATION_CODE_READ_LIMIT = 3;

class InvocationNotStarted extends Error {
  readonly failure: ConnectionFailure;
  constructor(message: string, code: "request_rejected" | "temporarily_unavailable" = "request_rejected") {
    super(message);
    this.failure = { code, origin: "runtime", retryable: code === "temporarily_unavailable" };
  }
}
class InvocationOutcomeUnknown extends Error {}

const activeAgentWrites = new Map<string, Promise<void>>();

async function serializeAgentWrites<T>(key: string, invoke: () => Promise<T>): Promise<T> {
  const previous = activeAgentWrites.get(key) ?? Promise.resolve();
  const current = previous.then(invoke);
  const settled = current.then(() => undefined, () => undefined);
  activeAgentWrites.set(key, settled);
  try { return await current; }
  finally { if (activeAgentWrites.get(key) === settled) activeAgentWrites.delete(key); }
}

/** Shared by fixed-call preflight and the final invocation boundary. */
export function prepareExecutorInvocation(ctx: OrgScopedContext, reference: InvocationReference,
  tool: { inputSchema?: unknown; readOnly?: boolean | null; destructive?: boolean | null }, arguments_: Record<string, unknown>,
  options: { blockAllWrites?: boolean; resumeOnly?: boolean; expand?: SandboxFileExpansion } = {}) {
  // Sandbox file placeholders are checked as the text the connector will receive.
  const checked = (value: Record<string, unknown>) => options.expand === undefined ? value : options.expand(value);
  const effect = tool.readOnly === true && tool.destructive !== true ? "read" as const : "write" as const;
  const fingerprint = automationOperationFingerprint(reference);
  const attributes = ctx.session.auth.current?.attributes;
  let keyed = false;
  // The keyed candidate's expansion is reused for the final check below.
  let expanded: unknown;
  if (effect === "write") {
    if (options.blockAllWrites) throw new InvocationNotStarted("This request permits reads only. Nothing was sent.");
    if (isAutomationPrincipal(ctx.session.auth.current)) {
      const parameter = idempotencyParameter(tool.inputSchema);
      if (typeof attributes?.runId !== "string") throw new InvocationNotStarted("The operation has no active agent run. Nothing was sent.");
      if (parameter !== null) {
        const candidate = withIdempotencyKey(arguments_, parameter, operationIdempotencyKey(attributes.runId,
          reference.reportDeliveryKey ? reportDispatchFingerprint(reference) : fingerprint, parameter));
        const candidateExpanded = checked(candidate);
        if (executorSchemaArgumentMisfits(tool.inputSchema, candidateExpanded) === null) {
          arguments_ = candidate;
          expanded = candidateExpanded;
          keyed = true;
        }
      }
    }
  }
  const misfits = options.resumeOnly ? null : executorSchemaArgumentMisfits(tool.inputSchema, keyed ? expanded : checked(arguments_));
  if (misfits !== null) {
    if (!executorSchemaUsable(tool.inputSchema)) {
      throw new InvocationNotStarted("the connector's input schema for this operation cannot be checked, so Puffle cannot send it with any arguments. Changing the arguments will not help. Nothing was sent.");
    }
    throw new InvocationNotStarted(keyed ? "the generated idempotency key cannot satisfy this operation's input schema. Nothing was sent."
      : `the operation arguments do not match the connector input schema${misfits.length > 0 ? ` (${misfits.join(", ")})` : ""}. Nothing was sent.`);
  }
  return { effect, fingerprint, arguments: arguments_, keyed };
}

/** The same host-side boundary applies to every call a program makes. The
 * model controls arguments, never effect classification, credentials or keys. */
/*
 * A provider that rate-limits a read usually answers again seconds later.
 * Measured on Preview: GitHub limited Unreviewed PR alerts and the stale issue
 * digest mid-pagination and each run ended incomplete on its first 429. A read
 * changes nothing, so the boundary waits and asks again, twice at most; a
 * write is never repeated here. A limit that outlasts the waits still fails.
 */
const READ_RATE_LIMIT_WAITS_MS = [5_000, 20_000];
const RATE_LIMITED = /\b(rate limit|rate-limit|too many requests|HTTP 429)\b/iu;

/*
 * A provider that answers 401, 403 or 429 refused that request. That proves the
 * call did nothing only when the call was that one request, which the executor
 * host proves from the app's source (a generated OpenAPI operation) and marks.
 * Measured on Preview: a Flaky Meter run's auto-allowed call (a write here,
 * since its read-only hint is unverified) got HTTP 429 after resume, and every
 * later run of the agent was refused with "no confirmed outcome". A
 * hand-written connector's refusal may follow a change it already made, so it
 * keeps the fence, as does a 5xx.
 */
const REFUSED_STATUSES = new Set([401, 403, 429]);

function refusalStatus(outcome: unknown): number | undefined {
  if (outcome === null || typeof outcome !== "object") return undefined;
  const record = outcome as Record<string, unknown>;
  const provider = record.provider !== null && typeof record.provider === "object" ? record.provider as Record<string, unknown> : record;
  return typeof provider.status === "number" ? provider.status : undefined;
}

export function providerRefusedBeforeActing(outcome: unknown): boolean {
  const status = refusalStatus(outcome);
  return isProvenProviderRefusal(outcome) && status !== undefined && REFUSED_STATUSES.has(status);
}

function rateLimitedRead(outcome: unknown): boolean {
  const value = (outcome as { value?: unknown } | null)?.value;
  const failure = connectedServiceFailureDetails(value);
  return failure !== null && RATE_LIMITED.test(failure.message);
}

export async function readWithRateLimitRetries<T>(read: () => Promise<T>, waits: readonly number[] = READ_RATE_LIMIT_WAITS_MS,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let result: T;
    try { result = await read(); }
    catch (cause) {
      if (attempt >= waits.length || !RATE_LIMITED.test(cause instanceof Error ? cause.message : String(cause))) throw cause;
      await sleep(waits[attempt]!);
      continue;
    }
    if (attempt >= waits.length || !rateLimitedRead(result)) return result;
    await sleep(waits[attempt]!);
  }
}

export function executorInvocationBoundary(source: OrgScopedContext, outerCallId: string, reference?: InvocationReference, expectedIdentity?: string,
  expandSandboxFiles: SandboxFileExpansion = sandboxFileExpansion(), observeSend?: (reference: ExecutorSendReference) => Promise<boolean>) {
  // Every invocation gets the expansion, so a placeholder this boundary did not
  // read is refused before dispatch instead of reaching a connector as text.
  // A refusal inside the runtime keeps its message for the run's answer.
  const invokeOptions = { expandInput: (input: unknown) => {
    try { return expandSandboxFiles(input); }
    catch (cause) {
      if (cause instanceof SandboxFilePlaceholderUnknown) { failed = true; refusal = cause.message; }
      throw cause;
    }
  } };
  const principal = source.session.auth.current;
  const ctx = { ...source, session: { ...source.session, auth: { ...source.session.auth,
    current: principal ? { ...principal, attributes: { ...principal.attributes } } : principal } } };
  let writes = false;
  let retrySafe = true;
  let reads = 0;
  let completed = 0;
  let outputPreview: string | undefined;
  let failed = false;
  let refusal: string | undefined;
  let refusalFailure: ConnectionFailure | undefined;
  const possibleDispatches = new Set<symbol>();
  const connections = new Set<string>();
  // Connector decoding may add defaults. Bind the original operation to the
  // trusted SDK approval id so resuming retains its fingerprint and key.
  const identities = new Map<string, { reference: InvocationReference; index: number }>();
  const readCalls = new Set<number>();
  let invocationIndex = 0;
  let ownerOnly = false;
  const verifiedTargets = new Map<string, Promise<void>>();
  const guarded: ToolCallGuard = async <T>(context: Parameters<ToolCallGuard>[0], value: unknown,
    invoke: (input: unknown, options?: ToolCallInvokeOptions) => Promise<T>, runtimeStarted?: () => boolean): Promise<T> => {
    if (context.profileId === null) {
      throw new InvocationNotStarted(`This definition is not connected. Call workspace connection_connect with integration ${context.connector} and the requested scope first. For a public no-auth route, omit authentication. Then discover the saved connection and retry. Nothing was sent.`);
    }
    // Checked first: an unread placeholder is refused before anything is marked.
    try { expandSandboxFiles.check(value); }
    catch (cause) {
      if (cause instanceof SandboxFilePlaceholderUnknown) throw new InvocationNotStarted(cause.message);
      throw cause;
    }
    // Private content, such as a person's private Slack channels, may enter
    // only a chat its owner alone can read. Mark the chat before the call.
    if (!ownerOnly && officialRegistration(context.connector)?.privateContent) {
      // A channel conversation, such as a Slack thread, is read by everyone in
      // it, so private content is never read into one.
      const channel = ctx.session.auth.current?.attributes?.chatOriginChannel;
      if (typeof channel === "string" && channel !== WEB_CHAT_ORIGIN.channel) {
        throw new InvocationNotStarted("This service's private content is read only in the person's own Puffle chat, never into a shared channel conversation. Nothing was sent.");
      }
      const { orgId } = await executorAccessCaller(ctx);
      if (typeof ctx.session.id !== "string" || !await markSessionOwnerOnly(ctx.session.id, orgId)) {
        throw new InvocationNotStarted("This conversation could not be made private to its owner, so this service's private content was not read. Nothing was sent.");
      }
      ownerOnly = true;
    }
    if (!isAutomationPrincipal(ctx.session.auth.current)) {
      if (reference?.reportDeliveryKey) throw new InvocationNotStarted("A report delivery key requires its active agent run. Nothing was sent.");
      return invoke(value, invokeOptions);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new InvocationNotStarted("The operation needs object arguments. Nothing was sent.");
    const principal = ctx.session.auth.current!;
    const attributes = principal.attributes!;
    const caller = await executorAccessCaller(ctx);
    const run = await withOrgScope(ctx, () => getAutomationDefinitionRun(caller.orgId, String(attributes.runId)));
    if (!run?.leaseToken || run.status !== "running" || run.automationId !== attributes.automationId
      || run.sessionId !== ctx.session.id || automationLeaseProof(run.leaseToken) !== attributes.automationLeaseProof) {
      throw new InvocationNotStarted("The operation no longer owns its active run. Nothing was sent.");
    }
    const leaseToken = run.leaseToken;
    const connection = reference?.connection ?? `${context.connector}.${context.scope}.${context.profileName ?? "account"}`;
    const [integration, owner, ...parts] = connection.split(".");
    const name = parts.join(".");
    if (integration !== context.connector || owner !== "org" && owner !== "user" || owner !== context.scope || !name
      || context.profileName && context.profileName !== name || reference && reference.tool !== context.tool) {
      throw new InvocationNotStarted("The operation does not match its selected account. Nothing was sent.");
    }
    const key = await executorV2CredentialKey(caller.orgId);
    if (key === null) throw new InvocationNotStarted("The connected-service runtime is unavailable. Nothing was sent.");
    const selected = await v2FixedOperationPreflight(caller, key, integration, owner, name, context.tool);
    if (selected.catalogUnavailable) {
      throw new InvocationNotStarted("The connected-service catalog is temporarily unavailable. Discover it again before continuing. Nothing was sent.", "temporarily_unavailable");
    }
    const arguments_ = value as Record<string, unknown>;
    let target: ReturnType<typeof automationConnectionTarget>;
    try { target = automationConnectionTarget(automationConnectionTargets(run.definition), connection, context.tool, arguments_,
      selected.tool?.readOnly === true && selected.tool.destructive !== true && context.destructive !== true,
      { accountId: selected.accountId, inputSchema: selected.tool?.inputSchema }); }
    catch (cause) { throw new InvocationNotStarted(cause instanceof Error ? cause.message : "The saved connection target could not be checked. Nothing was sent."); }
    const expected = target === null ? await withOrgScope(ctx, () => automationConnectionIdentity(caller.orgId, run.automationId, connection)) : null;
    if (!selected.invocationEnabled || !selected.tool || selected.deployment !== context.deployment
      || context.profileId !== null && (selected.profileId !== context.profileId || selected.profileRevision !== context.profileRevision)
      || expected !== null && selected.connectionIdentity !== expected
      || expectedIdentity !== undefined && selected.connectionIdentity !== expectedIdentity) {
      throw new InvocationNotStarted("The operation's account or definition changed. Discover it again before continuing. Nothing was sent.");
    }
    const write = selected.tool.readOnly !== true || context.destructive === true;
    const verifyTarget = async () => {
      if (target === null) return;
      const verificationKey = JSON.stringify([target, selected.connectionIdentity, selected.profileRevision, selected.deployment, write]);
      let verification = verifiedTargets.get(verificationKey);
      if (verification === undefined) {
        verification = withOrgScope(ctx, () => verifyAutomationConnectionTarget(caller, key, selected, target));
        verifiedTargets.set(verificationKey, verification);
      }
      try { await verification; }
      catch (cause) {
        verifiedTargets.delete(verificationKey);
        throw new InvocationNotStarted(cause instanceof Error ? cause.message : "The saved connection target could not be verified. Nothing was sent.");
      }
      // Remote verification must not admit a changed profile or an expired run.
      const current = await v2FixedOperationPreflight(caller, key, integration, owner, name, context.tool);
      const active = await withOrgScope(ctx, () => getAutomationDefinitionRun(caller.orgId, run.runId));
      if (!current.invocationEnabled || current.connectionIdentity !== selected.connectionIdentity || current.deployment !== selected.deployment
        || current.profileRevision !== selected.profileRevision || active?.status !== "running" || active.leaseToken !== leaseToken
        || active.sessionId !== ctx.session.id) throw new InvocationNotStarted("The connection or active run changed during verification. Nothing was sent.");
    };
    if (context.inputSchema == null) throw new InvocationNotStarted("The operation has no current input schema. Nothing was sent.");
    const retained = context.approvalRequestId === undefined ? undefined : identities.get(context.approvalRequestId);
    if (!reference && context.approvalRequestId !== undefined && retained === undefined) {
      throw new InvocationNotStarted("The approved operation's original identity is unavailable. Nothing was sent.");
    }
    const requested = reference ?? retained?.reference ?? { connection, tool: context.tool, arguments: arguments_ };
    let original: InvocationReference;
    let dispatchArguments: Record<string, unknown>;
    let legacyApproved = false;
    try {
      legacyApproved = await legacyAutomationReportOperation(run, requested, write, outerCallId);
      original = bindAutomationReportOperation(run, requested, write, legacyApproved);
      dispatchArguments = original === requested ? arguments_ : bindAutomationReportOperation(run, { ...requested, arguments: arguments_ }, write, legacyApproved).arguments;
    }
    catch (cause) { throw new InvocationNotStarted(cause instanceof Error ? cause.message : "The report send could not be verified."); }
    const index = retained?.index ?? invocationIndex++;
    const prepared = prepareExecutorInvocation(ctx, original, { inputSchema: context.inputSchema,
      readOnly: selected.tool.readOnly, destructive: context.destructive }, dispatchArguments, { expand: expandSandboxFiles });
    const { effect, fingerprint, arguments: dispatched, keyed } = prepared;
    if (reference === undefined && effect === "read" && !readCalls.has(index)) {
      if (readCalls.size >= AUTOMATION_CODE_READ_LIMIT) {
        // This page is still unread. Keep the same durable dependency fence as
        // a failed provider read, even if the program catches this refusal.
        if (!await withOrgScope(ctx, () => beginAutomationDefinitionConnectorRead({ orgId: caller.orgId,
          runId: run.runId, leaseToken, operationFingerprint: fingerprint, connection, claimId: randomUUID(), outerCallId }))) {
          throw new InvocationNotStarted("The runtime could not retain this deferred read's recovery state. Nothing was sent.");
        }
        throw new InvocationNotStarted(`This code program has used its ${AUTOMATION_CODE_READ_LIMIT} read-call slots. This read was not sent. Return the confirmed results and next page cursor, then continue the remaining reads in a new code call.`);
      }
      // Reserve before awaiting dispatch so concurrent calls cannot bypass the
      // bound. An approval resume retains this index and uses the same slot.
      readCalls.add(index);
    }
    writes ||= effect === "write";
    connections.add(connection);
    // The run history shows each call a provider refused before acting, so a
    // rate limit the runtime waited out is visible after the run, not only in logs.
    const recordRefusal = async (value: unknown) => {
      const status = providerRefusedBeforeActing(value) ? refusalStatus(value) : undefined;
      if (status === undefined) return;
      try { await withOrgScope(ctx, () => recordAutomationDefinitionProviderRefusal({ orgId: caller.orgId, runId: run.runId, leaseToken,
        connection, tool: context.tool, status })); }
      catch { /* the history line is advisory; the refusal itself was already handled */ }
    };
    const dispatchInvocation = async (): Promise<T> => {
      const receipt = { orgId: caller.orgId, runId: run.runId, leaseToken, operationFingerprint: fingerprint, claimId: randomUUID() };
      const dispatch = { ...receipt, operationFingerprint: createHash("sha256")
        .update(JSON.stringify([outerCallId, index, fingerprint])).digest("hex"), logicalFingerprint: fingerprint };
      if (original.reportDeliveryKey) {
        const destination = run.definition.destinations.find(destination => destination.type === "email"
          && original.reportDeliveryKey === `automation-definition:${run.runId}:${destination.destinationId}`);
        const config = destination?.config as { target?: unknown; connection?: unknown } | undefined;
        if (effect !== "write" || typeof config?.target !== "string"
          || typeof config.connection === "string" && config.connection !== connection
          || !automationEmailRecipientMatches(expandSandboxFiles(dispatched), config.target)) {
          throw new InvocationNotStarted("The report delivery key does not match this run's email destination and account. Nothing was sent.");
        }
        // One report slot, independent of the model's formatting or call id.
        // A confirmed claim replays; a pending claim remains uncertain.
        dispatch.operationFingerprint = reportDispatchFingerprint(original);
      }
      if (effect === "write") {
        const destinations = run.definition.destinations.filter(destination => destination.type === "email");
        if (destinations.length > 0) {
          const expanded = expandSandboxFiles(dispatched);
          const targetFingerprints = destinations.flatMap(destination => {
            const target = (destination.config as { target?: unknown } | null)?.target;
            return typeof target === "string" && automationEmailRecipientMatches(expanded, target)
              ? [automationEmailTargetFingerprint({ connection, tool: context.tool, target })] : [];
          });
          if (!observeSend || !await withOrgScope(ctx, () => observeSend({ runId: run.runId, operationFingerprint: fingerprint,
            targetFingerprints, bodyFingerprints: automationEmailBodyFingerprints(expanded),
            ...(original.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: original.reportDeliveryKey }) }))) {
            throw new InvocationNotStarted("The runtime could not retain this send's delivery evidence. Nothing was sent.");
          }
        }
        retrySafe &&= keyed;
        const claim = await withOrgScope(ctx, () => claimAutomationDefinitionConnectorWrite({ ...dispatch, outerCallId, keyed, connection, tool: context.tool,
          ...(legacyApproved ? { legacyReport: true } : {}),
          ...(original.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: original.reportDeliveryKey }) }));
        if (claim.status === "read_required") {
          throw new InvocationNotStarted(`A provider read on this account has not completed successfully${claim.callId ? ` (run call ${claim.callId})` : ""}. Retry that same read with the same arguments before writing. Discovery or an unrelated read cannot supply its missing state. No write was sent.`);
        }
        if (claim.status === "blocked") {
          retrySafe = false;
          possibleDispatches.add(Symbol());
          throw new InvocationOutcomeUnknown("This operation has no confirmed outcome. Inspect its provider state before repeating it. Independent authorized work can continue. An earlier run's change stays held until the agent's owner checks the provider and marks it in the run history as not sent or done; say so in the report.");
        }
        if (claim.status === "replayed") {
          possibleDispatches.add(Symbol());
          completed += 1;
          if (reference) outputPreview = fixedOutputPreview((claim.result as { value?: unknown })?.value);
          return claim.result as T;
        }
      }
      try { await verifyTarget(); }
      catch (cause) {
        if (effect === "write") await withOrgScope(ctx, () => settleAutomationDefinitionConnectorWrite({ ...dispatch, outcome: "not_started" }));
        throw cause;
      }
      if (effect === "read" && !await withOrgScope(ctx, () => beginAutomationDefinitionConnectorRead({ ...receipt, connection, outerCallId }))) {
        throw new InvocationNotStarted("The runtime could not retain this read's recovery state. Nothing was sent.");
      }
      const invocation = Symbol();
      possibleDispatches.add(invocation);
      try {
        const result = effect === "read" ? await readWithRateLimitRetries(() => invoke(dispatched, invokeOptions)) : await invoke(dispatched, invokeOptions);
        const outcome = result as { status?: string; requestId?: string; value?: unknown; toolError?: boolean };
        if (outcome.status === "approval-required" && typeof outcome.requestId === "string") identities.set(outcome.requestId, { reference: original, index });
        if (outcome.status === "completed" && !outcome.toolError && connectedServiceFailureDetails(outcome.value) === null) {
          if (effect === "write" && !await withOrgScope(ctx, () => settleAutomationDefinitionConnectorWrite({
            ...dispatch, outcome: "confirmed", result
          }))) throw new InvocationOutcomeUnknown("The provider replied but its durable result could not be saved. Do not resend the write.");
          if (effect === "read") {
            if (!await withOrgScope(ctx, () => completeAutomationDefinitionConnectorRead(receipt))) {
              throw new InvocationNotStarted("The provider read replied but its recovery state could not be saved. Retry the same read before writing.");
            }
            reads += 1;
          }
          if (reference) outputPreview = fixedOutputPreview(outcome.value);
          completed += 1;
        } else {
          if (outcome.status !== "approval-required") failed = true;
          if (["approval-required", "denied", "cancelled"].includes(outcome.status ?? "")
            || runtimeStarted?.() === false || connectedServiceFailureDetails(outcome.value)?.outcome === "not_started"
            || providerRefusedBeforeActing(outcome)) {
            possibleDispatches.delete(invocation);
            if (effect === "write") await withOrgScope(ctx, () => settleAutomationDefinitionConnectorWrite({ ...dispatch, outcome: "not_started" }));
          }
          await recordRefusal(outcome);
        }
        return result;
      } catch (cause) {
        failed = true;
        if (runtimeStarted?.() === false || providerRefusedBeforeActing(cause)) {
          possibleDispatches.delete(invocation);
          if (effect === "write") await withOrgScope(ctx, () => settleAutomationDefinitionConnectorWrite({ ...dispatch, outcome: "not_started" }));
        }
        await recordRefusal(cause);
        throw cause;
      }
    };
    return effect === "write"
      ? serializeAgentWrites(JSON.stringify([caller.orgId, run.automationId]), dispatchInvocation)
      : dispatchInvocation();
  };
  const guard: ToolCallGuard = async (context, value, invoke, runtimeStarted) => {
    try { return await guarded(context, value, invoke, runtimeStarted); }
    catch (cause) {
      failed = true;
      if (cause instanceof InvocationNotStarted || cause instanceof InvocationOutcomeUnknown) {
        refusal = cause.message;
        refusalFailure = cause instanceof InvocationNotStarted ? cause.failure : undefined;
      }
      throw cause;
    }
  };
  return { guard, summary: () => ({ effect: writes ? "write" as const : "read" as const, retrySafe: writes && retrySafe, refusal,
    completedCalls: completed, outputPreview,
    ...(possibleDispatches.size === 0 && refusalFailure ? { failure: refusalFailure } : {}),
    ...(!writes && !failed && reads > 0 && connections.size === 1 ? { readConnection: [...connections][0]! } : {}) }) };
}
