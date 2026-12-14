import {
  nativeSlackCredentialForTenant as channelSecretForTenant,
  hasNativeSlackCredential as hasChannelSecret,
  nativeSlackBindings as listBindings
} from "./native-slack-installation.ts";
import { listSlackWorkspaceChannels, nativeSlackApi, type SlackChannelDirectoryResult } from "./slack-delivery.ts";

export class NativeSlackDestinationValidationError extends Error {
  constructor(readonly code: string, message: string, readonly retryable: boolean) {
    super(message);
  }
}

export class NativeSlackDirectoryUnavailableError extends NativeSlackDestinationValidationError {
  constructor(code: string, message: string) {
    super(code, message, true);
  }
}

interface NativeSlackRecipientResponse {
  ok?: boolean;
  error?: string;
  needed?: string;
  user?: { id?: string; deleted?: boolean };
  channel?: { id?: string; is_im?: boolean; is_mpim?: boolean; is_private?: boolean; is_group?: boolean; is_member?: boolean; is_archived?: boolean; is_user_deleted?: boolean };
}

export interface NativeSlackRecipientValidationDependencies {
  bindings?: typeof listBindings;
  hasSecret?: typeof hasChannelSecret;
  secret?: typeof channelSecretForTenant;
  api?: (token: string, method: "users.info" | "conversations.info", body: Record<string, string>) => Promise<NativeSlackRecipientResponse>;
}

function unavailable(code = "slack_channel_lookup_failed"): NativeSlackDirectoryUnavailableError {
  return new NativeSlackDirectoryUnavailableError(code, "Slack destination availability could not be checked. Try again.");
}

// Slack answers these when it was busy or briefly unreachable. Any other
// refusal repeats on every attempt, so it is reported as final.
const TRANSIENT_SLACK_ERRORS = new Set(["ratelimited", "internal_error", "fatal_error", "service_unavailable", "request_timeout"]);
const SLACK_ERROR = /^[a-z_]{1,64}$/u;
const SLACK_SCOPES = /^[a-z:._]{1,64}(?:,[a-z:._]{1,64}){0,7}$/u;

type RecipientResult = SlackChannelDirectoryResult | { ok: true } | { ok: false; code: string; message: string; retryable: boolean };

function logRecipientFailure(orgId: string, method: string, slackError: string, httpStatus?: number): void {
  try {
    console.info(JSON.stringify({ event: "slack_destination_validation", outcome: "failed", organization_id: orgId, method, slackError, ...(httpStatus === undefined ? {} : { httpStatus }) }));
  } catch { /* Diagnostics cannot interrupt a save. */ }
}

function recipientRefusal(error: string | undefined, needed: string | undefined): { ok: false; code: string; message: string; retryable: boolean } {
  if (error === "user_not_found" || error === "channel_not_found") {
    return { ok: false, code: "slack_destination_not_found", message: "That Slack recipient or conversation is no longer available to Puffle.", retryable: false };
  }
  if (error === "missing_scope") {
    const scopes = typeof needed === "string" && SLACK_SCOPES.test(needed) ? ` (${needed})` : "";
    return { ok: false, code: "missing_scope", message: `Puffle's Slack app is missing a permission${scopes} needed to check this destination. A Slack workspace admin needs to reinstall Puffle in Slack, then save again.`, retryable: false };
  }
  if (error !== undefined && TRANSIENT_SLACK_ERRORS.has(error)) {
    return { ok: false, code: "slack_channel_lookup_failed", message: "Slack destination availability could not be checked. Try again.", retryable: true };
  }
  const named = error !== undefined && SLACK_ERROR.test(error) ? ` (${error})` : "";
  return { ok: false, code: "slack_destination_check_refused", message: `Slack refused the destination check${named}. Trying again will not help; tell the person this exact error instead.`, retryable: false };
}

async function recipientWorkspaceToken(
  orgId: string,
  workspace: string,
  dependencies: NativeSlackRecipientValidationDependencies,
): Promise<string> {
  const bindings = (await (dependencies.bindings ?? listBindings)(orgId)).filter(binding => binding.channel === "slack");
  const active = await Promise.all(bindings.map(async binding => ({
    id: binding.externalId,
    active: await (dependencies.hasSecret ?? hasChannelSecret)("slack", binding.externalId)
  })));
  const installed = active.filter(binding => binding.active).map(binding => binding.id);
  const requested = workspace.toLowerCase();
  const exact = installed.find(id => id.toLowerCase() === requested);
  const candidates = exact === undefined ? installed.filter(id => id.toLowerCase().startsWith(requested)) : [exact];
  if (candidates.length !== 1) {
    throw unavailable(candidates.length > 1 ? "ambiguous_slack_workspace" : "slack_workspace_not_connected");
  }
  const token = await (dependencies.secret ?? channelSecretForTenant)("slack", candidates[0]!, orgId);
  if (token === null) throw unavailable("slack_not_connected");
  return token;
}

async function validateRecipient(
  orgId: string,
  token: Promise<string>,
  target: string,
  dependencies: NativeSlackRecipientValidationDependencies,
): Promise<RecipientResult> {
  const user = target.startsWith("U");
  const method = user ? "users.info" : "conversations.info";
  try {
    const body: Record<string, string> = user ? { user: target } : { channel: target };
    let httpStatus: number | undefined;
    let result: NativeSlackRecipientResponse;
    if (dependencies.api) {
      result = await dependencies.api(await token, method, body);
    } else {
      // Slack ignores JSON arguments on these read methods: users.info answers
      // user_not_found and conversations.info answers invalid_arguments.
      const response = await nativeSlackApi({ token: await token, method, form: new URLSearchParams(body) });
      httpStatus = response.status;
      result = (response.body ?? {}) as NativeSlackRecipientResponse;
    }
    if (result.ok !== true) {
      const error = typeof result.error === "string" ? result.error : undefined;
      logRecipientFailure(orgId, method, error !== undefined && SLACK_ERROR.test(error) ? error : "unknown", httpStatus);
      // A rate limit or server failure is temporary whatever error string came with it.
      const outage = httpStatus === 429 ? "ratelimited" : (httpStatus ?? 0) >= 500 ? "service_unavailable" : undefined;
      return recipientRefusal(outage ?? error, result.needed);
    }
    const conversation = target.startsWith("G")
      ? result.channel?.is_mpim === true && result.channel.is_member !== false
        || (result.channel?.is_private === true || result.channel?.is_group === true) && result.channel.is_member === true
      : result.channel?.is_im === true;
    const available = user
      ? result.user?.id === target && result.user.deleted !== true
      : result.channel?.id === target && conversation && result.channel.is_archived !== true && result.channel.is_user_deleted !== true;
    if (!available) {
      return { ok: false, code: "slack_destination_not_found", message: "That Slack recipient or conversation is no longer available to Puffle.", retryable: false };
    }
    return { ok: true };
  } catch (cause) {
    const error = cause instanceof NativeSlackDirectoryUnavailableError ? cause : unavailable();
    if (!(cause instanceof NativeSlackDirectoryUnavailableError)) logRecipientFailure(orgId, method, "request_failed");
    return { ok: false, code: error.code, message: error.message, retryable: true };
  }
}

export async function validateNativeSlackDestinations(
  orgId: string,
  destinations: Array<{ type: string; config: unknown }>,
  lookup: typeof listSlackWorkspaceChannels = listSlackWorkspaceChannels,
  dependencies: NativeSlackRecipientValidationDependencies = {},
): Promise<Map<string, string>> {
  // The channel names the directory showed, by nativeSlackDestinationKey, so a
  // destination saved by ID can still be shown to people as #name.
  const names = new Map<string, string>();
  const reads = new Map<string, Promise<RecipientResult>>();
  const tokens = new Map<string, Promise<string>>();
  const checks: Array<{ read: Promise<RecipientResult>; workspace: string; target: string; channelName?: string }> = [];
  for (const destination of destinations) {
    if (destination.type !== "slack") continue;
    if (!destination.config || typeof destination.config !== "object") {
      throw new Error("Choose either a native Slack workspace or an external Slack connection before saving");
    }
    const config = destination.config as { workspace?: unknown; connection?: unknown; target?: unknown; channelName?: unknown };
    const workspace = typeof config.workspace === "string" && config.workspace.trim();
    const connection = typeof config.connection === "string" && config.connection.trim();
    if (Boolean(workspace) === Boolean(connection)) {
      throw new Error("Choose either a native Slack workspace or an external Slack connection before saving");
    }
    if (typeof config.target !== "string" || !config.target.trim() || config.target.trim().toLowerCase() === "me") {
      throw new Error("Choose a Slack channel or direct-message conversation before saving an agent");
    }
    const target = config.target.trim().replace(/^#/u, "");
    if (!workspace) continue;
    const recipient = /^[DU][A-Z0-9]{5,}$/u.test(target);
    const key = JSON.stringify(recipient ? [workspace, target] : [workspace]);
    if (!reads.has(key)) {
      if (recipient) {
        if (!tokens.has(workspace)) tokens.set(workspace, recipientWorkspaceToken(orgId, workspace, dependencies));
        reads.set(key, validateRecipient(orgId, tokens.get(workspace)!, target, dependencies));
      } else {
        reads.set(key, lookup(orgId, workspace));
      }
    }
    checks.push({ read: reads.get(key)!, workspace, target, ...(typeof config.channelName === "string" ? { channelName: config.channelName } : {}) });
  }
  for (const check of checks) {
    let result = await check.read;
    const joined = result.ok && "channels" in result && result.channels.some(channel => channel.id === check.target || channel.name === check.target);
    if (/^G[A-Z0-9]{5,}$/u.test(check.target) && !joined) {
      if (!tokens.has(check.workspace)) tokens.set(check.workspace, recipientWorkspaceToken(orgId, check.workspace, dependencies));
      const key = JSON.stringify([check.workspace, check.target]);
      if (!reads.has(key)) reads.set(key, validateRecipient(orgId, tokens.get(check.workspace)!, check.target, dependencies));
      result = await reads.get(key)!;
    }
    if (!result.ok) {
      if ("retryable" in result && !result.retryable) {
        throw new NativeSlackDestinationValidationError(result.code, result.message, false);
      }
      if (result.code === "slack_destination_not_found") {
        throw new NativeSlackDestinationValidationError(result.code, "That Slack recipient or conversation is no longer available to Puffle.", false);
      }
      throw new NativeSlackDirectoryUnavailableError(result.code, result.message);
    }
    if ("channels" in result && !result.channels.some(channel => channel.id === check.target || channel.name === check.target)) {
      const label = check.channelName ? `#${check.channelName.replace(/^#/u, "")}` : "That Slack channel";
      throw new NativeSlackDestinationValidationError("slack_destination_not_found", `${label} is no longer available to Puffle. Invite Puffle to the channel and try again.`, false);
    }
    const channel = "channels" in result ? result.channels.find(value => value.id === check.target || value.name === check.target) : undefined;
    if (channel?.name) names.set(nativeSlackDestinationKey(check.workspace, check.target), channel.name.replace(/^#/u, ""));
  }
  return names;
}

export function nativeSlackDestinationKey(workspace: string, target: string): string {
  return JSON.stringify([workspace.trim(), target.trim().replace(/^#/u, "")]);
}
