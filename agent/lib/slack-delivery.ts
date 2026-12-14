import { createHash } from "node:crypto";
import {
  NativeSlackInstallationUnavailableError,
  nativeSlackCredentialForTenant as channelSecretForTenant,
  hasNativeSlackCredential as hasChannelSecret,
  nativeSlackBindings as listBindings
} from "./native-slack-installation.ts";
import {
  claimOutboundReconciliation,
  markOutboundAmbiguous,
  markOutboundDelivered,
  markOutboundDispatchStarted,
  markOutboundFailed,
  releaseOutboundAfterVerifiedAbsence,
  reserveOutbound,
  renewOutboundClaim
} from "./receipts.ts";
import { SLACK_POST_TIMEOUT_MS } from "./slack-api.ts";
import { normalizeSlackTarget } from "./slack-target.ts";
import { prepareOutboundFiles } from "./outbound-file-preparation.ts";

const SLACK_API_BASE = process.env.PUFFLE_SLACK_API_BASE ?? "https://slack.com/api/";
const SLACK_CHANNEL_PAGE_LIMIT = 200;
const SLACK_CHANNEL_PAGE_CAP = 10;
const SLACK_POST_ATTEMPTS = 3;
const SLACK_RETRY_CAP_MS = 5_000;

type SlackReceiptStatus = "pending" | "delivered" | "terminal" | "retryable" | "conflict";

export interface SlackApiResponse {
  status: number;
  retryAfter: string | null;
  body: unknown;
}

/** A file to post alongside a message, already read into memory by the caller. */
export interface SlackOutboundFile {
  filename: string;
  bytes: Uint8Array;
  mediaType?: string;
  title?: string;
}

export interface SlackMessageIdentity {
  name: string;
  avatarUrl?: string;
}

export interface SlackDeliveryDependencies {
  bindings(orgId: string): Promise<Array<{ channel: string; externalId: string }>>;
  hasSecret(channel: "slack", externalId: string): Promise<boolean>;
  secret(orgId: string, channel: "slack", externalId: string): Promise<string | null>;
  reserve(
    orgId: string,
    input: { deliveryKey: string; channel: string; target: string; body: string }
  ): Promise<{ status: SlackReceiptStatus; deliveryKey: string; claimed: boolean; claimToken?: string | null; providerMessageId?: string | null; failureCode?: string | null; providerOperationKey?: string | null }>;
  markDispatched(orgId: string, deliveryKey: string, claimToken: string): Promise<boolean>;
  renew(orgId: string, deliveryKey: string, claimToken: string): Promise<boolean>;
  markDelivered(orgId: string, deliveryKey: string, claimToken: string, providerMessageId?: string): Promise<boolean>;
  markFailed(orgId: string, deliveryKey: string, claimToken: string, status: "terminal" | "retryable", failureCode: string): Promise<boolean>;
  reconcile: typeof claimOutboundReconciliation;
  markAmbiguous: typeof markOutboundAmbiguous;
  /** Reopens a send a complete provider read proved absent; see releaseOutboundAfterVerifiedAbsence. */
  releaseAbsent?: typeof releaseOutboundAfterVerifiedAbsence;
  api(input: {
    token: string;
    method: "conversations.list" | "conversations.open" | "conversations.history" | "conversations.replies" | "chat.postMessage" | "files.getUploadURLExternal" | "files.completeUploadExternal";
    query?: URLSearchParams;
    body?: Record<string, unknown>;
    form?: URLSearchParams;
  }): Promise<SlackApiResponse>;
  upload(input: { url: string; bytes: Uint8Array; contentType: string }): Promise<{ status: number }>;
  wait(milliseconds: number): Promise<void>;
  /** The token's granted scopes, or null when Slack did not say. */
  tokenScopes?(token: string): Promise<readonly string[] | null>;
}

type SlackInstallationDependencies = Pick<
  SlackDeliveryDependencies,
  "bindings" | "hasSecret" | "secret" | "api"
>;

export interface SlackWorkspaceChannel {
  id: string;
  name: string;
  private: boolean;
}

export type SlackChannelDirectoryResult =
  | { ok: true; workspaceId: string; channels: SlackWorkspaceChannel[] }
  | { ok: false; code: string; message: string };

export type SlackDeliveryResult =
  | {
      ok: true;
      status: "delivered" | "duplicate";
      workspaceId: string | null;
      target: string;
      channelId: string | null;
      messageId: string | null;
    }
  | {
      ok: false;
      failed: true;
      status: "retryable" | "terminal";
      code: string;
      message: string;
    };

const dependencies: SlackDeliveryDependencies = {
  bindings: listBindings,
  hasSecret: hasChannelSecret,
  secret: (orgId, channel, externalId) => channelSecretForTenant(channel, externalId, orgId),
  reserve: reserveOutbound,
  markDispatched: markOutboundDispatchStarted,
  renew: renewOutboundClaim,
  markDelivered: markOutboundDelivered,
  markFailed: markOutboundFailed,
  reconcile: claimOutboundReconciliation,
  markAmbiguous: markOutboundAmbiguous,
  releaseAbsent: releaseOutboundAfterVerifiedAbsence,
  api: slackApi,
  upload: slackUpload,
  wait: milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  tokenScopes: slackTokenScopes
};

export { slackApi as nativeSlackApi };

class SlackDeliveryError extends Error {
  constructor(
    readonly code: string,
    readonly disposition: "retryable" | "terminal",
    message: string
  ) {
    super(message);
  }
}

interface SlackObject {
  has_more?: unknown;
  messages?: unknown;
  metadata?: unknown;
  event_payload?: unknown;
  event_type?: unknown;
  id?: unknown;
  bot_id?: unknown;
  thread_ts?: unknown;
  ok?: unknown;
  error?: unknown;
  needed?: unknown;
  channel?: unknown;
  ts?: unknown;
  channels?: unknown;
  upload_url?: unknown;
  file_id?: unknown;
  response_metadata?: unknown;
}

/**
 * Delivers one idempotent message through the Slack workspace installed for
 * this tenant. The workspace token is resolved in-process and never returned.
 */
export async function deliverSlackMessage(
  orgId: string,
  input: { deliveryKey?: string; target: string; body: string; workspace?: string; threadTs?: string; files?: SlackOutboundFile[]; identity?: SlackMessageIdentity; blocks?: Record<string, unknown>[] },
  deps: SlackDeliveryDependencies = dependencies
): Promise<SlackDeliveryResult> {
  let target: string;
  let installation: { workspaceId: string; token: string };
  try {
    target = normalizeSlackTarget(input.target);
    // The installation is resolved before the receipt so a caller with no
    // delivery key gets one keyed to the team ID this actually sends through:
    // two spellings of the same workspace must not reserve two receipts.
    installation = await installedSlackWorkspace(orgId, deps, input.workspace);
  }
  catch (cause) {
    const error = cause instanceof SlackDeliveryError
      ? cause
      : cause instanceof NativeSlackInstallationUnavailableError
      ? new SlackDeliveryError("slack_not_connected", "retryable", cause.message)
      : new SlackDeliveryError("invalid_slack_target", "retryable", "Use a Slack channel name or channel ID.");
    return failure(error.disposition, error.code, error.message);
  }
  const deliveryKey = input.deliveryKey ?? slackFallbackDeliveryKey(installation.workspaceId, target, slackDeliveryText(input));
  const delivery = {
    deliveryKey,
    channel: "slack",
    target,
    body: slackDeliveryText(input)
  };
  const receipt = await deps.reserve(orgId, delivery);
  if (receipt.status === "conflict") {
    return failure("terminal", "delivery_key_conflict", "That delivery key was already used for different content.");
  }
  if (!receipt.claimed) {
    if (receipt.status === "delivered") {
      return {
        ok: true,
        status: "duplicate",
        workspaceId: null,
        target,
        channelId: null,
        messageId: receipt.providerMessageId ?? null
      };
    }
    if (receipt.status === "terminal") {
      const code = receipt.failureCode ?? "previous_delivery_terminal";
      if (code === "slack_delivery_ambiguous" || code === "outbound_delivery_ambiguous") {
        const recovery = await deps.reconcile(orgId, delivery, code);
        if (!recovery) return failure("retryable", "delivery_in_progress", "This delivery is being verified.");
        return reconcileSlackDelivery(orgId, input, installation, target, deliveryKey, recovery, deps);
      }
      return failure(
        "terminal",
        code,
        "This delivery previously failed permanently. Fix the destination and use a new delivery key."
      );
    }
    return failure("retryable", "delivery_in_progress", "A delivery with that key is already in progress.");
  }
  if (!receipt.claimToken) {
    return failure("terminal", "delivery_claim_missing", "The delivery could not establish durable ownership and was not sent.");
  }

  const workspaceId = installation.workspaceId;
  let dispatched = false;
  let providerMessageId: string | undefined;
  const dispatchStartedAt = new Date().toISOString();
  let channelId: string | undefined;
  try {
    const renew = async () => {
      if (!await deps.renew(orgId, deliveryKey, receipt.claimToken!)) {
        throw new SlackDeliveryError(
          "delivery_claim_expired",
          "retryable",
          "Delivery ownership expired before Slack was called. Puffle did not send the message."
        );
      }
    };
    const dispatch = async () => {
      if (dispatched) return;
      if (!await deps.markDispatched(orgId, deliveryKey, receipt.claimToken!)) {
        throw new SlackDeliveryError("delivery_claim_expired", "retryable", "Delivery ownership expired before Slack was called. Nothing was sent.");
      }
      dispatched = true;
    };
    channelId = await resolveSlackChannel(installation.token, target, deps, renew);
    // Slack accepts a custom sender name from an app without
    // chat:write.customize and silently shows the app's own name, so the
    // agent is named in the message whenever the token lacks that scope.
    let identity = input.identity, body = input.body, blocks = input.blocks;
    if (identity !== undefined && !await customSenderAllowed(installation.token, deps)) {
      const sender = senderLine(identity);
      body = `${sender}\n${body}`;
      if (blocks !== undefined) blocks = [{ type: "context", elements: [{ type: "mrkdwn", text: sender }] }, ...blocks];
      identity = undefined;
    }
    const posted = input.files !== undefined && input.files.length > 0
      ? await uploadSlackFiles(installation.token, channelId, input.files, body, input.threadTs, deps, renew, dispatch, identity)
      : await postSlackMessage(installation.token, channelId, body, input.threadTs, deps, renew, dispatch,
        receipt.providerOperationKey ? slackDeliveryIdentity(receipt.providerOperationKey, orgId, workspaceId, deliveryKey, target, input) : undefined, identity, blocks);
    providerMessageId = `${posted.channelId}:${posted.messageId}`;
    if (!await deps.markDelivered(orgId, deliveryKey, receipt.claimToken, providerMessageId)) {
      throw new SlackDeliveryError(
        "slack_delivery_ambiguous",
        "terminal",
        "Slack accepted the message, but Puffle could not save its receipt. Check the channel before retrying."
      );
    }
    return {
      ok: true,
      status: "delivered",
      workspaceId,
      target,
      channelId: posted.channelId,
      messageId: posted.messageId
    };
  } catch (cause) {
    if (dispatched && (providerMessageId !== undefined || !(cause instanceof SlackDeliveryError) || cause.code === "slack_delivery_ambiguous")) {
      return reconcileSlackDelivery(orgId, input, installation, target, deliveryKey,
        { claimToken: receipt.claimToken, providerMessageId: providerMessageId ?? null, dispatchStartedAt,
          providerOperationKey: receipt.providerOperationKey ?? null }, deps, channelId);
    }
    const error = cause instanceof SlackDeliveryError
      ? cause
      : new SlackDeliveryError(
          "slack_delivery_not_started",
          "retryable",
          "Slack delivery did not start. Nothing was sent; retry the same delivery."
        );
    await deps.markFailed(orgId, deliveryKey, receipt.claimToken, error.disposition, error.code);
    return failure(error.disposition, error.code, error.message);
  }
}

function slackDeliveryIdentity(operationKey: string, orgId: string, workspaceId: string, deliveryKey: string,
  target: string, input: Parameters<typeof deliverSlackMessage>[1]): string {
  return createHash("sha256").update(JSON.stringify([
    operationKey, orgId, workspaceId, deliveryKey, target, input.threadTs ?? null, slackDeliveryText(input)
  ])).digest("hex");
}

async function reconcileSlackDelivery(orgId: string, input: Parameters<typeof deliverSlackMessage>[1],
  installation: { workspaceId: string; token: string }, target: string, deliveryKey: string,
  recovery: NonNullable<Awaited<ReturnType<typeof claimOutboundReconciliation>>>, deps: SlackDeliveryDependencies,
  knownChannelId?: string): Promise<SlackDeliveryResult> {
  let providerMessageId = recovery.providerMessageId;
  let retryable = recovery.providerOperationKey !== null && !input.files?.length;
  // True only when every page since the send was read and none carried it.
  let readAll = false;
  try {
    const renew = async () => {
      if (!await deps.renew(orgId, deliveryKey, recovery.claimToken)) throw new Error("delivery claim expired");
    };
    if (providerMessageId === null && retryable) {
      const channelId = knownChannelId ?? await resolveSlackChannel(installation.token, target, deps, renew);
      const identity = slackDeliveryIdentity(recovery.providerOperationKey!, orgId, installation.workspaceId, deliveryKey, target, input);
      const oldest = String(Math.max(0, Date.parse(recovery.dispatchStartedAt) / 1_000 - 60));
      let cursor = "";
      for (let page = 0; page < SLACK_CHANNEL_PAGE_CAP; page++) {
        await renew();
        const query = new URLSearchParams({ channel: channelId, oldest, inclusive: "true", include_all_metadata: "true", limit: "100" });
        if (cursor) query.set("cursor", cursor);
        if (input.threadTs) query.set("ts", input.threadTs);
        const response = await deps.api({ token: installation.token,
          method: input.threadTs ? "conversations.replies" : "conversations.history", query });
        const body = asSlackObject(response.body);
        if (response.status < 200 || response.status >= 300 || body.ok !== true) {
          retryable = !["missing_scope", "no_permission", "not_allowed_token_type", "invalid_auth", "token_revoked", "channel_not_found", "not_in_channel"]
            .includes(string(body.error) ?? "");
          break;
        }
        if (!Array.isArray(body.messages)) break;
        for (const value of body.messages) {
          const message = asSlackObject(value);
          const metadata = asSlackObject(message.metadata);
          const payload = asSlackObject(metadata.event_payload);
          const ts = string(message.ts);
          const threadTs = string(message.thread_ts);
          if (ts && string(message.bot_id) && metadata.event_type === "puffle_delivery" && payload.id === identity
            && (input.threadTs ? threadTs === input.threadTs : threadTs === null || threadTs === ts)) {
            providerMessageId = `${channelId}:${ts}`;
            break;
          }
        }
        if (providerMessageId !== null) break;
        cursor = slackNextCursor(body);
        if (!cursor) {
          // Time-based pagination can still have more results without a cursor.
          readAll = body.has_more === undefined || body.has_more === false;
          break;
        }
      }
    }
    if (providerMessageId !== null && await deps.markDelivered(orgId, deliveryKey, recovery.claimToken, providerMessageId)) {
      const separator = providerMessageId.indexOf(":");
      return { ok: true, status: "delivered", workspaceId: installation.workspaceId, target,
        channelId: providerMessageId.slice(0, separator), messageId: providerMessageId.slice(separator + 1) };
    }
    // Slack shows a stored message in history within seconds. A complete read
    // well after the send that still lacks it means Slack never stored it, so
    // the message is sent again under the same identity, a bounded number of
    // times, rather than never arriving. Only an ID target qualifies: a channel
    // name resolved again can name a different channel than the first send.
    if (providerMessageId === null && readAll && retryable && /^[CDGU][A-Z0-9]{5,}$/u.test(target) && deps.releaseAbsent
      && await deps.releaseAbsent(orgId, deliveryKey, recovery.claimToken)) {
      return deliverSlackMessage(orgId, input, deps);
    }
  } catch {
    // A failed or incomplete read never proves the original send was absent.
  }
  await deps.markAmbiguous(orgId, deliveryKey, recovery.claimToken, providerMessageId ?? undefined);
  return failure(retryable || providerMessageId !== null ? "retryable" : "terminal", "slack_delivery_ambiguous",
    retryable || providerMessageId !== null
      ? "Slack delivery is being verified. Retry the same delivery key to recover its receipt without sending again."
      : "Slack delivery remains unconfirmed and could not be verified with the available provider access. Independent work can continue.");
}

/** Lists channels the installed bot has joined without exposing its token. */
export async function listSlackWorkspaceChannels(
  orgId: string,
  workspace: string,
  deps: SlackInstallationDependencies = dependencies
): Promise<SlackChannelDirectoryResult> {
  let installation: { workspaceId: string; token: string };
  try {
    installation = await installedSlackWorkspace(orgId, deps, workspace);
  } catch (cause) {
    const error = cause instanceof SlackDeliveryError
      ? cause
      : new SlackDeliveryError("slack_channel_lookup_failed", "retryable", "Slack channel lookup failed. Try again.");
    return { ok: false, code: error.code, message: error.message };
  }

  const channels = new Map<string, SlackWorkspaceChannel>();
  for (const types of ["public_channel", "private_channel"] as const) {
    let cursor = "";
    for (let page = 0; page < SLACK_CHANNEL_PAGE_CAP; page += 1) {
      const query = slackChannelListQuery(cursor, types);
      let response: SlackApiResponse;
      try {
        response = await deps.api({ token: installation.token, method: "conversations.list", query });
      } catch {
        return { ok: false, code: "slack_channel_lookup_failed", message: "Slack channel lookup failed. Try again." };
      }
      const body = asSlackObject(response.body);
      if (body.ok !== true) {
        const code = string(body.error) ?? "slack_channel_lookup_failed";
        if (types === "private_channel" && code === "missing_scope") break;
        return { ok: false, code, message: safeSlackError(code) };
      }
      for (const candidate of Array.isArray(body.channels) ? body.channels : []) {
        if (!candidate || typeof candidate !== "object") continue;
        const channel = candidate as { id?: unknown; name?: unknown; is_member?: unknown; is_private?: unknown };
        if (channel.is_member !== true || typeof channel.id !== "string" || typeof channel.name !== "string") continue;
        if (!channel.id || !channel.name) continue;
        channels.set(channel.id, { id: channel.id, name: channel.name, private: channel.is_private === true });
      }
      cursor = slackNextCursor(body);
      if (!cursor) break;
      if (page === SLACK_CHANNEL_PAGE_CAP - 1) {
        return {
          ok: false,
          code: "slack_channel_directory_incomplete",
          message: "Slack returned too many channels to validate safely. Narrow the installation or try again."
        };
      }
    }
  }

  return {
    ok: true,
    workspaceId: installation.workspaceId,
    channels: [...channels.values()].sort((left, right) => left.name.localeCompare(right.name))
  };
}

/** Stable key for a caller that did not supply one, over the resolved destination. */
export function slackFallbackDeliveryKey(workspaceId: string, target: string, text: string): string {
  return createHash("sha256")
    .update(`slack:${workspaceId}:${target}:${text}`)
    .digest("hex")
    .slice(0, 32);
}

function failure(
  status: "retryable" | "terminal",
  code: string,
  message: string
): Extract<SlackDeliveryResult, { ok: false }> {
  return { ok: false, failed: true, status, code, message };
}

async function installedSlackWorkspace(
  orgId: string,
  deps: SlackInstallationDependencies,
  requestedWorkspace?: string
): Promise<{ workspaceId: string; token: string }> {
  const slack = (await deps.bindings(orgId)).filter(binding => binding.channel === "slack");
  const installed: string[] = [];
  for (const binding of slack) {
    if (await deps.hasSecret("slack", binding.externalId)) installed.push(binding.externalId);
  }
  if (installed.length === 0) {
    throw new SlackDeliveryError(
      "slack_not_connected",
      "retryable",
      "This workspace has no active Slack installation. Connect Slack and retry."
    );
  }
  const workspaceId = selectSlackWorkspace(installed, requestedWorkspace);
  const token = await deps.secret(orgId, "slack", workspaceId);
  if (token === null) {
    throw new SlackDeliveryError(
      "slack_not_connected",
      "retryable",
      "The Slack installation no longer has a usable credential. Reconnect Slack and retry."
    );
  }
  return { workspaceId, token };
}

/** Picks the installation to send through, refusing to guess between several. */
function selectSlackWorkspace(installed: string[], requestedWorkspace?: string): string {
  if (requestedWorkspace === undefined) {
    if (installed.length > 1) {
      throw new SlackDeliveryError(
        "multiple_slack_workspaces",
        "retryable",
        `Multiple Slack workspaces are connected. Specify workspace: ${installed.join(", ")}.`
      );
    }
    return installed[0]!;
  }
  const requested = requestedWorkspace.trim().toLowerCase();
  const exact = installed.find(id => id.toLowerCase() === requested);
  if (exact !== undefined) return exact;
  const prefixed = installed.filter(id => id.toLowerCase().startsWith(requested));
  if (prefixed.length > 1) {
    throw new SlackDeliveryError(
      "ambiguous_slack_workspace",
      "retryable",
      `Workspace ${requestedWorkspace} matches several connected workspaces. Use a full team ID: ${prefixed.join(", ")}.`
    );
  }
  if (prefixed.length === 0) {
    throw new SlackDeliveryError(
      "slack_workspace_not_connected",
      "retryable",
      `Workspace ${requestedWorkspace} is not connected. Connected: ${installed.join(", ")}.`
    );
  }
  return prefixed[0]!;
}

/** The receipt fingerprint includes files and buttons so changed content cannot replay as a duplicate. */
function slackDeliveryText(input: { body: string; files?: SlackOutboundFile[]; blocks?: Record<string, unknown>[] }): string {
  const body = input.blocks === undefined ? input.body : `${input.body}\n[blocks:${createHash("sha256").update(JSON.stringify(input.blocks)).digest("hex")}]`;
  if (input.files === undefined || input.files.length === 0) return body;
  const digest = createHash("sha256")
    .update(JSON.stringify(input.files.map(file => [
      file.filename,
      createHash("sha256").update(file.bytes).digest("hex")
    ])))
    .digest("hex")
    .slice(0, 16);
  return `${body}\n[files:${digest}]`;
}

async function resolveSlackChannel(
  token: string,
  target: string,
  deps: SlackDeliveryDependencies,
  renew: () => Promise<void>
): Promise<string> {
  if (/^U[A-Z0-9]{5,}$/.test(target)) {
    await renew();
    const response = await deps.api({ token, method: "conversations.open", body: { users: target } });
    const body = asSlackObject(response.body);
    const channel = asSlackObject(body.channel);
    const channelId = string(channel.id);
    if (response.status < 200 || response.status >= 300 || body.ok !== true || !channelId || !/^D[A-Z0-9]{5,}$/.test(channelId)) {
      const code = string(body.error);
      throw new SlackDeliveryError(code ?? "slack_dm_lookup_failed", "retryable", code ? safeSlackError(code)
        : "Slack could not establish the direct-message conversation. No message was sent; retry the same delivery.");
    }
    return channelId;
  }
  if (/^[CDG][A-Z0-9]{5,}$/.test(target)) return target;
  let cursor = "";
  for (let page = 0; page < SLACK_CHANNEL_PAGE_CAP; page++) {
    const query = slackChannelListQuery(cursor);
    let response: SlackApiResponse;
    try {
      await renew();
      response = await deps.api({ token, method: "conversations.list", query });
    } catch (cause) {
      if (cause instanceof SlackDeliveryError) throw cause;
      throw new SlackDeliveryError(
        "slack_channel_lookup_failed",
        "retryable",
        "Slack channel lookup failed before any message was sent. Try again."
      );
    }
    const body = asSlackObject(response.body);
    if (body.ok !== true) {
      const code = string(body.error) ?? "slack_channel_lookup_failed";
      if (code === "missing_scope") return target;
      throw new SlackDeliveryError(code, "retryable", safeSlackError(code));
    }
    const channels = Array.isArray(body.channels) ? body.channels : [];
    for (const candidate of channels) {
      if (!candidate || typeof candidate !== "object") continue;
      const channel = candidate as { id?: unknown; name?: unknown };
      if (channel.name === target && typeof channel.id === "string" && channel.id.length > 0) return channel.id;
    }
    cursor = slackNextCursor(body);
    if (!cursor) break;
  }
  throw new SlackDeliveryError(
    "slack_channel_not_found",
    "retryable",
    `Slack channel #${target} was not found or Puffle is not a member of it.`
  );
}

function slackChannelListQuery(
  cursor: string,
  types = "public_channel,private_channel",
): URLSearchParams {
  const query = new URLSearchParams({
    exclude_archived: "true",
    limit: String(SLACK_CHANNEL_PAGE_LIMIT),
    types
  });
  if (cursor) query.set("cursor", cursor);
  return query;
}

function slackNextCursor(body: SlackObject): string {
  const metadata = body.response_metadata && typeof body.response_metadata === "object"
    ? body.response_metadata as { next_cursor?: unknown }
    : null;
  return string(metadata?.next_cursor)?.trim() ?? "";
}

/** Names the agent in the message when Slack will not show it as the sender. */
function senderLine(identity: SlackMessageIdentity): string {
  return `*${identity.name.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;")}*`;
}

async function postSlackMessage(
  token: string,
  channel: string,
  text: string,
  threadTs: string | undefined,
  deps: SlackDeliveryDependencies,
  renew: () => Promise<void>,
  dispatch: () => Promise<void>,
  deliveryIdentity: string | undefined,
  identity?: SlackMessageIdentity,
  blocks?: Record<string, unknown>[]
): Promise<{ channelId: string; messageId: string }> {
  for (let attempt = 1; attempt <= SLACK_POST_ATTEMPTS; attempt++) {
    let response: SlackApiResponse;
    await renew();
    await dispatch();
    try {
      response = await deps.api({
        token,
        method: "chat.postMessage",
        body: {
          channel,
          ...(deliveryIdentity ? { metadata: { event_type: "puffle_delivery", event_payload: { id: deliveryIdentity } } } : {}),
          text,
          ...(blocks === undefined ? {} : { blocks }),
          ...(identity === undefined ? {} : { username: identity.name, ...(identity.avatarUrl === undefined ? {} : { icon_url: identity.avatarUrl }) }),
          ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
          unfurl_links: false,
          unfurl_media: false
        }
      });
    } catch {
      throw new SlackDeliveryError(
        "slack_delivery_ambiguous",
        "terminal",
        "Slack may have received the message, so Puffle will not send it again automatically. Check the channel before retrying."
      );
    }
    const body = asSlackObject(response.body);
    if (body.ok === true) {
      const channelId = string(body.channel);
      const messageId = string(body.ts);
      if (!channelId || !messageId) {
        throw new SlackDeliveryError(
          "slack_delivery_ambiguous",
          "terminal",
          "Slack accepted the request without a message receipt. Check the channel before retrying."
        );
      }
      return { channelId, messageId };
    }
    const code = string(body.error) ?? "slack_delivery_failed";
    if (code === "fatal_error" || response.status >= 500 || (body.ok !== false && response.status !== 429)) {
      throw new SlackDeliveryError("slack_delivery_ambiguous", "terminal", "Slack's response did not establish the delivery outcome.");
    }
    if (code === "missing_scope" && identity !== undefined && body.needed === "chat:write.customize") {
      // The app cannot post under the agent's name, so the message names it.
      const sender = senderLine(identity);
      text = `${sender}\n${text}`;
      if (blocks !== undefined) blocks = [{ type: "context", elements: [{ type: "mrkdwn", text: sender }] }, ...blocks];
      identity = undefined;
      attempt -= 1;
      continue;
    }
    const temporarilyRejected = response.status === 429 || code === "ratelimited" || code === "rate_limited" || code === "service_unavailable";
    if (temporarilyRejected && attempt < SLACK_POST_ATTEMPTS) {
      const retrySeconds = Number(response.retryAfter);
      const retryMs = Number.isFinite(retrySeconds) && retrySeconds >= 0 ? retrySeconds * 1_000 : 1_000;
      await deps.wait(Math.min(retryMs, SLACK_RETRY_CAP_MS));
      continue;
    }
    if (temporarilyRejected) {
      throw new SlackDeliveryError(code, "retryable", "Slack temporarily refused the message. Try again later.");
    }
    throw new SlackDeliveryError(code, "retryable", safeSlackError(code));
  }
  throw new SlackDeliveryError("slack_delivery_failed", "retryable", "Slack temporarily refused the message. Try again later.");
}

const SCOPE_CACHE_MS = 15 * 60_000;
const scopeCache = new Map<string, { scopes: readonly string[] | null; at: number }>();

/**
 * Slack names a token's scopes in the x-oauth-scopes header of every Web API
 * response. auth.test is the cheapest call that returns it; the answer is
 * cached per token for a while, keyed by a hash so no token is kept in memory.
 */
async function slackTokenScopes(token: string): Promise<readonly string[] | null> {
  const key = createHash("sha256").update(token).digest("hex");
  const cached = scopeCache.get(key);
  if (cached && Date.now() - cached.at < SCOPE_CACHE_MS) return cached.scopes;
  let scopes: readonly string[] | null = null;
  try {
    const response = await fetch(new URL("auth.test", SLACK_API_BASE), {
      method: "POST", headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(SLACK_POST_TIMEOUT_MS)
    });
    const header = response.headers.get("x-oauth-scopes");
    scopes = header === null ? null : header.split(",").map(scope => scope.trim()).filter(Boolean);
  } catch {
    scopes = null;
  }
  if (scopes !== null) scopeCache.set(key, { scopes, at: Date.now() });
  return scopes;
}

/** Custom sender identity needs a confirmed scope; otherwise the body names the agent. */
async function customSenderAllowed(token: string, deps: SlackDeliveryDependencies): Promise<boolean> {
  const scopes = await deps.tokenScopes?.(token).catch(() => null) ?? null;
  return scopes !== null && scopes.includes("chat:write.customize");
}

async function slackApi(input: {
  token: string;
  method: "conversations.list" | "conversations.open" | "conversations.info" | "conversations.history" | "conversations.replies" | "users.info" | "chat.postMessage" | "files.getUploadURLExternal" | "files.completeUploadExternal";
  query?: URLSearchParams;
  body?: Record<string, unknown>;
  form?: URLSearchParams;
}): Promise<SlackApiResponse> {
  const url = new URL(input.method, SLACK_API_BASE);
  if (input.query) url.search = input.query.toString();
  const response = await fetch(url, {
    method: input.body || input.form ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${input.token}`,
      ...(input.body ? { "content-type": "application/json; charset=utf-8" } : {}),
      ...(input.form ? { "content-type": "application/x-www-form-urlencoded" } : {})
    },
    body: input.body ? JSON.stringify(input.body) : input.form ? input.form.toString() : undefined,
    signal: AbortSignal.timeout(SLACK_POST_TIMEOUT_MS)
  });
  let body: unknown;
  try { body = await response.json(); }
  catch { body = null; }
  return { status: response.status, retryAfter: response.headers.get("retry-after"), body };
}

const SLACK_FILE_METHODS = {
  grant: "files.getUploadURLExternal",
  complete: "files.completeUploadExternal"
} as const;

/**
 * Posts files through Slack's external upload flow: one upload grant plus a
 * byte POST per file, then one complete call that shares them to the channel.
 * Everything before the complete call is invisible, so only a failure inside
 * the complete call is ambiguous.
 */
async function uploadSlackFiles(
  token: string,
  channel: string,
  files: readonly SlackOutboundFile[],
  comment: string,
  threadTs: string | undefined,
  deps: SlackDeliveryDependencies,
  renew: () => Promise<void>,
  dispatch: () => Promise<void>,
  identity?: SlackMessageIdentity
): Promise<{ channelId: string; messageId: string }> {
  const uploaded = await prepareOutboundFiles(files, async file => {
    await renew();
    let grant: SlackApiResponse;
    try {
      grant = await deps.api({
        token,
        method: SLACK_FILE_METHODS.grant,
        form: new URLSearchParams({
          filename: file.filename,
          length: String(file.bytes.byteLength)
        })
      });
    } catch {
      throw new SlackDeliveryError(
        "slack_file_upload_failed",
        "retryable",
        "Slack could not start the file upload. Nothing was sent; try again."
      );
    }
    const grantBody = asSlackObject(grant.body);
    if (grantBody.ok !== true) {
      const code = string(grantBody.error) ?? "slack_file_upload_failed";
      if (code === "missing_scope" || code === "no_permission" || code === "not_allowed") {
        throw new SlackDeliveryError(
          "slack_files_scope_missing",
          "terminal",
          "The Slack app is not allowed to send files. Add the files:write scope to it, reinstall it in the workspace, and try again."
        );
      }
      throw new SlackDeliveryError(code, "retryable", "Slack could not start the file upload. Nothing was sent; try again.");
    }
    const uploadUrl = string(grantBody.upload_url);
    const fileId = string(grantBody.file_id);
    if (uploadUrl === null || fileId === null) {
      throw new SlackDeliveryError(
        "slack_file_upload_failed",
        "retryable",
        "Slack answered the file upload without an upload address. Nothing was sent; try again."
      );
    }
    await renew();
    let put: { status: number };
    try {
      put = await deps.upload({
        url: uploadUrl,
        bytes: file.bytes,
        contentType: file.mediaType ?? "application/octet-stream"
      });
    } catch {
      throw new SlackDeliveryError(
        "slack_file_upload_failed",
        "retryable",
        "Slack could not receive the file contents. Nothing was sent; try again."
      );
    }
    if (put.status >= 400) {
      throw new SlackDeliveryError(
        "slack_file_upload_failed",
        "retryable",
        "Slack could not receive the file contents. Nothing was sent; try again."
      );
    }
    return { id: fileId, title: file.title ?? file.filename };
  });

  for (let attempt = 1; attempt <= SLACK_POST_ATTEMPTS; attempt++) {
    let response: SlackApiResponse;
    await renew();
    await dispatch();
    try {
      const form = new URLSearchParams({
        files: JSON.stringify(uploaded),
        channel_id: channel
      });
      if (threadTs !== undefined) form.set("thread_ts", threadTs);
      if (comment.length > 0) form.set("initial_comment", comment);
      if (identity !== undefined) {
        form.set("username", identity.name);
        if (identity.avatarUrl !== undefined) form.set("icon_url", identity.avatarUrl);
      }
      response = await deps.api({ token, method: SLACK_FILE_METHODS.complete, form });
    } catch {
      throw new SlackDeliveryError(
        "slack_delivery_ambiguous",
        "terminal",
        "Slack may have received the files, so Puffle will not send them again automatically. Check the channel before retrying."
      );
    }
    const body = asSlackObject(response.body);
    if (body.ok === true) {
      return { channelId: channel, messageId: uploaded.map(file => file.id).sort().join(",") };
    }
    const code = string(body.error) ?? "slack_delivery_failed";
    if (code === "fatal_error" || response.status >= 500 || (body.ok !== false && response.status !== 429)) {
      throw new SlackDeliveryError("slack_delivery_ambiguous", "terminal", "Slack's response did not establish the file delivery outcome.");
    }
    if (code === "missing_scope" && identity !== undefined && body.needed === "chat:write.customize") {
      comment = comment.length > 0 ? `${senderLine(identity)}\n${comment}` : senderLine(identity);
      identity = undefined;
      attempt -= 1;
      continue;
    }
    const temporarilyRejected = response.status === 429 || code === "ratelimited" || code === "rate_limited" || code === "service_unavailable";
    if (temporarilyRejected && attempt < SLACK_POST_ATTEMPTS) {
      const retrySeconds = Number(response.retryAfter);
      const retryMs = Number.isFinite(retrySeconds) && retrySeconds >= 0 ? retrySeconds * 1_000 : 1_000;
      await deps.wait(Math.min(retryMs, SLACK_RETRY_CAP_MS));
      continue;
    }
    if (temporarilyRejected) {
      throw new SlackDeliveryError(code, "retryable", "Slack temporarily refused the file delivery. Try again later.");
    }
    if (code === "missing_scope" || code === "no_permission" || code === "not_allowed") {
      throw new SlackDeliveryError(
        "slack_files_scope_missing",
        "terminal",
        "The Slack app is not allowed to send files. Add the files:write scope to it, reinstall it in the workspace, and try again."
      );
    }
    throw new SlackDeliveryError(code, "retryable", safeSlackError(code));
  }
  throw new SlackDeliveryError("slack_delivery_failed", "retryable", "Slack temporarily refused the file delivery. Try again later.");
}

/** Raw-byte upload to the external upload URL Slack issued. */
async function slackUpload(input: { url: string; bytes: Uint8Array; contentType: string }): Promise<{ status: number }> {
  const response = await fetch(input.url, {
    method: "POST",
    headers: { "content-type": input.contentType },
    body: input.bytes as unknown as BodyInit,
    signal: AbortSignal.timeout(SLACK_POST_TIMEOUT_MS)
  });
  await response.body?.cancel();
  return { status: response.status };
}

function asSlackObject(value: unknown): SlackObject {
  return value && typeof value === "object" ? value as SlackObject : {};
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function safeSlackError(code: string): string {
  switch (code) {
    case "channel_not_found":
      return "Slack could not find that channel. Check the channel name or ID and make sure Puffle can access it.";
    case "not_in_channel":
    case "no_permission":
      return "Puffle is not allowed to post in that Slack channel. Invite Puffle to the channel and retry.";
    case "is_archived":
      return "That Slack channel is archived.";
    case "invalid_auth":
    case "not_authed":
    case "token_expired":
    case "token_revoked":
    case "account_inactive":
      return "The Slack installation is no longer authorized. Reconnect Slack and retry.";
    case "missing_scope":
      return "The Slack installation needs updated permissions. Reconnect Slack and retry.";
    default:
      return `Slack refused the message (${code}).`;
  }
}
