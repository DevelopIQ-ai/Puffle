import { AsyncLocalStorage } from "node:async_hooks";
import { defineState } from "eve/context";
import { currentSlackIdentity, type SlackChannelIdentity } from "./slack-workspace.ts";

interface Auth {
  readonly principalId?: string;
}
interface Context {
  readonly session: {
    readonly id: string;
    readonly auth: { readonly current: Auth | null; readonly initiator: Auth | null };
  };
}
type Resolution = "current" | "initiator" | "unavailable";
type AuthKind = "slack" | "clerk" | "other" | "absent";
type WorkspaceFields = Pick<SlackChannelIdentity, "kind" | "teamId" | "tenantId"> & {
  slotId?: string; environmentId?: string; generation?: number; deploymentId?: string;
};
interface Snapshot {
  currentAuth: AuthKind;
  initiatorAuth: AuthKind;
  resolution: Resolution;
  workspace: WorkspaceFields | null;
}
const previousWorkspace = defineState<Snapshot | null>("puffle.slack.diagnostics", () => null);
const deliveryScope = new AsyncLocalStorage<Record<string, unknown>>();

function authKind(auth: Auth | null): AuthKind {
  if (auth == null) return "absent";
  if (auth.principalId?.startsWith("slack:")) return "slack";
  if (auth.principalId?.startsWith("clerk:")) return "clerk";
  return "other";
}

function workspaceFields(identity: SlackChannelIdentity | undefined): WorkspaceFields | null {
  if (identity === undefined) return null;
  return identity.kind === "generic"
    ? { kind: identity.kind, teamId: identity.teamId, tenantId: identity.tenantId }
    : { kind: identity.kind, teamId: identity.teamId, tenantId: identity.tenantId,
      slotId: identity.slotId, environmentId: identity.environmentId,
      generation: identity.generation, deploymentId: identity.deploymentId };
}

function write(record: Record<string, unknown>): void {
  try { console.info(JSON.stringify(record)); } catch { /* Diagnostics cannot interrupt a reply. */ }
}

/** Logs only allowlisted metadata when auth kind or workspace resolution changes. */
export function observeSlackWorkspace(
  event: { type: string; eventId?: string; data?: unknown },
  ctx: Context,
  identity: SlackChannelIdentity | undefined,
  resolution: Resolution
): void {
  const previous = previousWorkspace.get();
  if (identity === undefined && previous === null) return;
  const snapshot: Snapshot = {
    currentAuth: authKind(ctx.session.auth.current), initiatorAuth: authKind(ctx.session.auth.initiator),
    resolution, workspace: workspaceFields(identity)
  };
  if (JSON.stringify(previous) === JSON.stringify(snapshot)) return;
  const data = event.data as { turnId?: unknown } | undefined;
  write({
    event: "slack_workspace_resolution", sessionId: ctx.session.id,
    eventType: event.type, eventId: event.eventId,
    ...(typeof data?.turnId === "string" ? { turnId: data.turnId } : {}),
    currentAuth: snapshot.currentAuth, initiatorAuth: snapshot.initiatorAuth,
    previousCurrentAuth: previous?.currentAuth, previousResolution: previous?.resolution,
    resolution, ...(snapshot.workspace ?? previous?.workspace)
  });
  previousWorkspace.update(() => snapshot);
}

const ERROR_CODES = new Set([
  "missing_scope", "invalid_auth", "not_authed", "token_revoked", "account_inactive",
  "channel_not_found", "not_in_channel", "thread_not_found", "ratelimited", "restricted_action"
]);

function errorCode(cause: unknown): string {
  if (typeof cause === "string") return ERROR_CODES.has(cause) ? cause : "unknown";
  if (cause instanceof Error) {
    if (cause.message === "a slack call about no particular workspace") return "no_workspace";
    if (cause.message === "preview Slack identity does not belong to this deployment") return "preview_identity_mismatch";
    if (cause.message === "preview Slack slot assignment is stale") return "preview_assignment_stale";
    if (cause.message === "preview Slack bot token is not configured") return "preview_token_missing";
    if (cause.message.startsWith("no active slack workspace binding for ")) return "workspace_binding_missing";
    if (cause.message.startsWith("slack workspace ") && cause.message.endsWith(" no longer belongs to this tenant")) return "workspace_rebound";
    if (cause.message.startsWith("no slack token is installed for ")) return "workspace_token_missing";
    if (cause.name === "TimeoutError" || cause.name === "AbortError") return "timeout";
    const code = (cause as Error & { code?: unknown }).code;
    if (typeof code === "string" && ERROR_CODES.has(code)) return code;
  }
  return "unknown";
}

/** Keeps failures visible even when Eve swallows startTyping's exception. */
export function logSlackTokenFailure(cause: unknown): void {
  const scope = deliveryScope.getStore();
  if (scope !== undefined) write({ event: "slack_delivery", ...scope, outcome: "failed", stage: "token_resolution", errorCode: errorCode(cause) });
}

export function withSlackDeliveryDiagnostics<T>(
  ctx: Context, turnId: string, eventType: string, operation: "typing" | "reply", work: () => Promise<T>
): Promise<T> {
  const scope = {
    sessionId: ctx.session.id, turnId, eventType,
    currentAuth: authKind(ctx.session.auth.current), initiatorAuth: authKind(ctx.session.auth.initiator),
    ...workspaceFields(currentSlackIdentity()), operation
  };
  write({ event: "slack_delivery", ...scope, outcome: "requested" });
  return deliveryScope.run(scope, work);
}

/** Observes the actual response without changing the request, response, or errors. */
export function createSlackDiagnosticFetch(request: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const scope = deliveryScope.getStore();
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = url.pathname.split("/").at(-1);
    if (scope === undefined || (scope.operation === "typing" ? method !== "assistant.threads.setStatus" : method !== "chat.postMessage")) {
      return request(input, init);
    }
    let response: Response;
    try { response = await request(input, init); }
    catch (cause) {
      write({ event: "slack_delivery", ...scope, method, outcome: "failed", errorCode: errorCode(cause) });
      throw cause;
    }
    try {
      const body = await response.clone().json() as { ok?: boolean; error?: unknown };
      const succeeded = response.ok && body.ok === true;
      write({ event: "slack_delivery", ...scope, method, outcome: succeeded ? "succeeded" : "failed",
        httpStatus: response.status, ...(succeeded ? {} : { errorCode: errorCode(body.error) }) });
    } catch {
      write({ event: "slack_delivery", ...scope, method, outcome: "failed", httpStatus: response.status, errorCode: "invalid_response" });
    }
    return response;
  };
}
