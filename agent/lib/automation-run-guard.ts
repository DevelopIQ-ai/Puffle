import { createHash } from "node:crypto";
import type { ExecutorConnectedServiceFailure } from "./executor-runs.ts";
import { browserScriptMayWrite } from "./browser-auth.ts";

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export type AutomationRunActionFailure = {
  message: string;
  outcome: ExecutorConnectedServiceFailure["outcome"] | "side_effect_free" | "retry_safe";
  connection?: string;
  actionCallId?: string;
  dependencyNeedsOwner?: boolean;
  dependencyFailureCode?: string;
  operationKey?: string;
};

/**
 * The connector failures only an agent's owner can clear: an account to
 * reconnect or restore, access to grant, a card to answer, a service to set
 * up. The service_* codes describe Puffle's own connector setup, not the
 * owner's, so they stay out and reach operators. The run tool shows these as owner setup steps and the lifecycle files a
 * run that hit only these as owner-fixable, from this one list, so the two
 * never disagree. Anything else, including a code this list does not know,
 * is the platform's to fix and reaches operators.
 */
export const OWNER_DEPENDENCY_FAILURES: ReadonlySet<string> = new Set([
  "account_changed", "connection_missing", "authentication_required", "authentication_rejected",
  "authorization_incomplete", "workspace_permission_denied", "approval_pending", "provider_configuration_invalid",
  "definition_missing"
]);

export const expectedOwnerDependencyFailure = (code: string | undefined): boolean => code !== undefined && OWNER_DEPENDENCY_FAILURES.has(code);

export interface AutomationVerificationRead {
  callId: string;
  connection: string | null;
}

export interface AutomationProviderOperation {
  callId: string;
  connection: string;
  effect: "read" | "write";
  operationFingerprint: string;
}

export interface PossibleAutomationWriteRequest {
  callId: string;
  connection: string | null;
  operationFingerprint: string | null;
  browser: boolean;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function automationOperationFingerprint(input: { connection: string; tool: string; arguments: Record<string, unknown> }): string {
  return createHash("sha256").update(canonicalJson({ connection: input.connection, tool: input.tool, arguments: input.arguments })).digest("hex");
}

/** Bind a saved email destination without retaining its address or message in a receipt. */
export function automationEmailTargetFingerprint(input: { connection: string; tool: string; target: string }): string {
  return automationOperationFingerprint({ connection: input.connection, tool: input.tool, arguments: { recipient: input.target.toLowerCase() } });
}

/** The complete report, without retaining message text in the send journal. */
export function automationEmailBodyFingerprint(body: string): string {
  return createHash("sha256").update(body.replace(/\r\n/gu, "\n").trim()).digest("hex");
}

export function automationEmailBodyFingerprints(arguments_: unknown): string[] {
  const root = record(arguments_);
  const input = record(root?.input);
  return [...new Set([root, input, record(input?.body)].flatMap(place => place === null ? []
    : ["body", "text", "content", "message", "message_text", "html", "body_text", "body_html"].flatMap(field =>
      typeof place[field] === "string" ? [automationEmailBodyFingerprint(place[field])] : [])))];
}

/** Match recipient fields only, never an address mentioned in the body or sender. */
export function automationEmailRecipientMatches(arguments_: unknown, target: string): boolean {
  const root = record(arguments_);
  const input = record(root?.input);
  return [root, input, record(input?.body)].some(place => place !== null
    && ["to", "recipient", "recipient_email", "recipients", "to_email", "email", "email_address"].some(field => {
      const value = place[field];
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return typeof text === "string" && text.toLowerCase().split(/[\s,;<>"[\]()]+/u).includes(target.toLowerCase());
    }));
}

/** Browser and computer requests need a pending action before dispatch.
 * Connector invocations record their live effect and dispatch claim in the
 * executor guard; model-written input alone cannot establish their effect. */
export function possibleAutomationWriteRequest(value: unknown): PossibleAutomationWriteRequest | null {
  const action = record(value);
  if (action?.kind !== "tool-call"
    || typeof action.callId !== "string" || !action.callId.trim()) return null;
  if (action.toolName === "computer") return {
    callId: action.callId, connection: null, operationFingerprint: null, browser: true
  };
  if (action.toolName !== "browser") return null;
  const browserInput = record(action.input);
  if (browserInput?.action === "inspect_account") return null;
  if (browserInput?.action === "run" && typeof browserInput.script === "string"
    && !browserScriptMayWrite(browserInput.script)) return null;
  return { callId: action.callId, connection: null, operationFingerprint: null, browser: true };
}

export function automationActionResultCallId(value: unknown): string | null {
  const result = record(value);
  return result?.kind === "tool-result" && typeof result.callId === "string" && result.callId.trim()
    ? result.callId : null;
}

/** Runtime-authored effect evidence for one completed fixed operation. */
export function automationProviderOperation(value: unknown): AutomationProviderOperation | null {
  const result = record(value);
  if (result?.kind !== "tool-result" || result.toolName !== "run") return null;
  const output = record(result.output);
  if (output?.failed === true) return null;
  const operation = record(output?.operation);
  if (operation?.version !== 1 || operation.kind !== "provider_operation"
    || (operation.effect !== "read" && operation.effect !== "write")
    || typeof operation.callId !== "string" || !operation.callId.trim()
    || typeof operation.connection !== "string" || !operation.connection.trim()
    || typeof operation.operationFingerprint !== "string" || !operation.operationFingerprint.trim()) return null;
  return {
    callId: operation.callId,
    connection: operation.connection,
    effect: operation.effect,
    operationFingerprint: operation.operationFingerprint
  };
}

/** A completed, eligible provider read can be named by the final structured
 * result. It never clears verification by itself, so unrelated activity cannot
 * make an uncertain automation eligible for completion or destination delivery. */
export function automationVerificationReadCallId(value: unknown): string | null {
  return automationVerificationRead(value)?.callId ?? null;
}

export function automationVerificationRead(value: unknown): AutomationVerificationRead | null {
  const result = record(value);
  if (result?.kind !== "tool-result" || result.toolName !== "run") return null;
  const output = record(result.output);
  if (output?.failed === true) return null;
  const verification = record(output?.verification);
  if (!((verification?.version === 1 || verification?.version === 2)
    && verification.kind === "provider_read"
    && typeof verification.callId === "string"
    && verification.callId.trim().length > 0)) return null;
  return {
    callId: verification.callId,
    connection: typeof verification.connection === "string" && verification.connection.length > 0
      ? verification.connection : null
  };
}

/** Finds the failure envelope Executor returns when a connected-service call was rejected. */
export function connectedServiceFailureDetails(value: unknown, depth = 0): AutomationRunActionFailure | null {
  if (depth > 8) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const failure = connectedServiceFailureDetails(item, depth + 1);
      if (failure !== null) return failure;
    }
    return null;
  }
  const item = record(value);
  if (item === null) return null;
  const error = record(item.error);
  if (item.ok === false && error !== null) {
    const message = typeof error.message === "string" ? error.message.trim() : "";
    const code = typeof error.code === "string" ? error.code.trim() : "";
    const boundedMessage = (message || code || "the connected service rejected the call").slice(0, 500);
    return { message: boundedMessage, outcome: "outcome_unknown" };
  }
  for (const child of Object.values(item)) {
    const failure = connectedServiceFailureDetails(child, depth + 1);
    if (failure !== null) return failure;
  }
  return null;
}

export function connectedServiceFailure(value: unknown): string | null {
  return connectedServiceFailureDetails(value)?.message ?? null;
}

/** Reads the same failure envelope when Executor captured it through console output. */
export function connectedServiceFailureDetailsInLogs(logs: string[]): AutomationRunActionFailure | null {
  for (const line of logs) {
    const text = line.replace(/^\[[^\]]+\]\s*/u, "");
    for (let index = 0; index < text.length; index += 1) {
      if (text[index] !== "{" && text[index] !== "[") continue;
      try {
        const failure = connectedServiceFailureDetails(JSON.parse(text.slice(index)));
        if (failure !== null) return failure;
        break;
      } catch {
        // A label may precede the JSON value, so keep looking for its start.
      }
    }
  }
  return null;
}

export function connectedServiceFailureInLogs(logs: string[]): string | null {
  return connectedServiceFailureDetailsInLogs(logs)?.message ?? null;
}

/**
 * The failed reads inside one batched `run` result, each with its own
 * classification. A batch is reads only, so every entry is side-effect free;
 * an owner-needed dependency on any read is kept on that read.
 */
export function failedAutomationBatchActions(value: unknown): AutomationRunActionFailure[] {
  const result = record(value);
  if (result?.kind !== "tool-result" || result.toolName !== "run") return [];
  const output = record(result.output);
  if (output === null || record(output.batch) === null || !Array.isArray(output.results)) return [];
  const failures: AutomationRunActionFailure[] = [];
  for (const item of output.results) {
    const entry = record(item);
    if (entry === null || entry.ok !== false) continue;
    const actionFailure = record(entry.actionFailure);
    const message = typeof entry.output === "string" && entry.output.trim().length > 0 ? entry.output.trim().slice(0, 500) : "A batched read failed.";
    failures.push({
      message,
      outcome: "side_effect_free",
      ...(typeof entry.connection === "string" && entry.connection.length > 0 ? { connection: entry.connection } : {}),
      ...(actionFailure?.dependencyNeedsOwner === true ? { dependencyNeedsOwner: true } : {}),
      ...(typeof actionFailure?.dependencyFailureCode === "string" ? { dependencyFailureCode: actionFailure.dependencyFailureCode } : {}),
      ...(typeof actionFailure?.actionCallId === "string" && actionFailure.actionCallId.length > 0 ? { actionCallId: actionFailure.actionCallId } : {})
    });
  }
  return failures;
}

/** Reads the first failed `run` result from Eve's durable action stream. */
export function failedAutomationRunAction(value: unknown): AutomationRunActionFailure | null {
  const result = record(value);
  if (result?.kind !== "tool-result" || result.toolName !== "run") return null;
  const output = record(result.output);
  // Any non-owner failure keeps a mixed batch actionable as a production error.
  const batched = failedAutomationBatchActions(value);
  if (batched.length) return batched.find(failure => !failure.dependencyNeedsOwner || !expectedOwnerDependencyFailure(failure.dependencyFailureCode)) ?? batched[0]!;
  if (output?.failed !== true || typeof output.output !== "string") {
    return null;
  }
  const message = output.output.trim();
  const actionFailure = record(output.actionFailure);
  const connection = typeof actionFailure?.connection === "string" && actionFailure.connection.length > 0
    ? actionFailure.connection : undefined;
  const actionCallId = typeof actionFailure?.actionCallId === "string" && actionFailure.actionCallId.length > 0
    ? actionFailure.actionCallId
    : typeof result.callId === "string" && result.callId.length > 0 ? result.callId : undefined;
  return {
    message: message ? message.slice(0, 500) : "A required connected-service call failed.",
    outcome: actionFailure?.version === 1 && actionFailure.outcome === "not_started" ? "not_started"
      : actionFailure?.version === 2 && actionFailure.outcome === "side_effect_free" ? "side_effect_free"
      : actionFailure?.version === 2 && actionFailure.outcome === "retry_safe" ? "retry_safe" : "outcome_unknown",
    ...(connection === undefined ? {} : { connection }),
    ...(actionFailure?.dependencyNeedsOwner === true ? { dependencyNeedsOwner: true } : {}),
    ...(typeof actionFailure?.dependencyFailureCode === "string" ? { dependencyFailureCode: actionFailure.dependencyFailureCode } : {}),
    ...(actionCallId === undefined ? {} : { actionCallId }),
    ...(typeof actionFailure?.operationKey === "string" && /^[a-f0-9]{64}$/u.test(actionFailure.operationKey)
      ? { operationKey: actionFailure.operationKey } : {})
  };
}
