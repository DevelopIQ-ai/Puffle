import { createHmac } from "node:crypto";
import { AUTOMATION_RUN_ARTIFACT_LIMIT, confirmedAutomationOperationFingerprints, open, query, slackMemberRegistrySync, withActiveTenant, withTenant, writeChatAgentReplyTurn, type AgentAvatarShape, type AgentAvatarTone, type AutomationDefinitionDelivery, type AutomationDefinitionRun, type AutomationDefinitionResultRepairState, type AutomationDefinitionOwner, type AutomationDestinationConfig, type SlackMemberSummary, type VersionedAutomationAdapterConfig } from "@puffle/memory";
import { authorizeAutomationMemberOrganization } from "./automation-run-auth.ts";
import { automationEmailBodyFingerprint, automationEmailBodyFingerprints, automationEmailTargetFingerprint, automationOperationFingerprint } from "./automation-run-guard.ts";
import { executorRunScope } from "./executor-runs.ts";
import { postToPublicUrl } from "./mcp-client.ts";
import { executorInventory, executorIntegrationTools, readExecutorCallOutcome, runExecutorOperation, type ExecutorIntegrationTool, type ExecutorRun } from "./executor.ts";
import type { OrgScopedContext } from "./org.ts";
import { deliverSlackMessage, type SlackMessageIdentity, type SlackOutboundFile } from "./slack-delivery.ts";
import { captureAutomationTelemetry, type AutomationTelemetryInput } from "./automation-telemetry.ts";
import { consoleOrigin } from "./console-origin.ts";
import { downloadChatArtifact, listChatArtifacts, type ChatArtifact } from "./chat-artifacts.ts";
import { consoleEnvironment } from "./console-store.ts";
import { automationAgentDeliveryText, automationAgentMention } from "./automation-agent-address.ts";
import { automationAgentAvatarPath, automationAgentAvatarUrl } from "./automation-agent-avatar.ts";
import { prepareOutboundFiles } from "./outbound-file-preparation.ts";

export interface AutomationDestinationDeliveryAdapter {
  type: string;
  version: number;
  present(input: {
    automationId: string;
    automationName: string;
    agentMention?: string;
    sessionId: string | null;
    canonicalResult: string;
    consoleOrigin: string | null;
    destination: AutomationDestinationConfig;
  }): string;
  deliver(input: {
    orgId: string;
    owner: AutomationDefinitionOwner;
    destination: AutomationDestinationConfig;
    presentation: string;
    files?: AutomationDeliveryFile[];
    deliveryKey: string;
    identity?: SlackMessageIdentity;
    agentAvatarPath?: string;
    /** One line naming the agent and what this result is, for destinations with a subject. */
    title?: string;
    runId?: string;
  }): Promise<AutomationDestinationDeliveryResult>;
  replyDestination?(destination: AutomationDestinationConfig, conversation: VersionedAutomationAdapterConfig): AutomationDestinationConfig | null;
}

/** A file the run delivered with deliver_file, shared to its destinations. */
export interface AutomationDeliveryFile {
  filename: string;
  mediaType: string;
  bytes: Uint8Array;
}

export { AUTOMATION_RUN_ARTIFACT_LIMIT } from "@puffle/memory";

export class AutomationDeliveryArtifactManifestError extends Error {}

/** Freeze the bounded metadata before settling the run, including an empty selection. */
export async function automationRunArtifactManifest(orgId: string, sessionId: string, createdAfter: Date): Promise<ChatArtifact[]> {
  if (!Number.isFinite(createdAfter.getTime())) throw new Error("agent artifact window is invalid");
  const listed = await withActiveTenant(orgId, tenant => withTenant(tenant, () =>
    listChatArtifacts({ orgId, environment: consoleEnvironment(), sourceSessionId: sessionId, createdAfter })
  ));
  if (listed === null) throw new Error("agent artifact metadata is unavailable");
  if (listed.length > AUTOMATION_RUN_ARTIFACT_LIMIT) {
    console.warn("agent run artifacts truncated", { orgId, sessionId, delivered: listed.length, limit: AUTOMATION_RUN_ARTIFACT_LIMIT });
  }
  return listed.slice(0, AUTOMATION_RUN_ARTIFACT_LIMIT);
}

/** Files the run delivered with deliver_file. A frozen manifest requires every
 * promised blob; legacy window collection skips missing or corrupt blobs.
 * Anything beyond the first ten stays in the chat but is not attached.
 * createdAfter scopes the collection to the current run: an automation's
 * session outlives its runs, so without it a delivery would attach files an
 * earlier run of the same agent left behind. */
export async function automationRunArtifacts(orgId: string, sessionId: string, createdAfter?: Date, manifest?: ChatArtifact[]): Promise<AutomationDeliveryFile[]> {
  if (manifest !== undefined) {
    if (manifest.length > AUTOMATION_RUN_ARTIFACT_LIMIT || manifest.some(file => !file || file.orgId !== orgId
      || file.sourceSessionId !== sessionId || file.environment !== consoleEnvironment()
      || [file.turnId, file.callId, file.filename, file.mediaType, file.objectKey].some(value => typeof value !== "string" || !value)
      || typeof file.digest !== "string" || !/^[a-f0-9]{64}$/u.test(file.digest) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0)) {
      throw new AutomationDeliveryArtifactManifestError("agent delivery artifact manifest scope is invalid");
    }
    // A promised attachment cannot silently disappear from a retry's bound content.
    return prepareOutboundFiles(manifest, async artifact => ({ filename: artifact.filename, mediaType: artifact.mediaType,
      bytes: await downloadChatArtifact(artifact) }));
  }
  try {
    // Metadata reads stay inside the tenant scope; blob downloads run outside
    // it so a slow store never holds the tenant lock.
    const listed = await withActiveTenant(orgId, tenant => withTenant(tenant, () =>
      listChatArtifacts({ orgId, environment: consoleEnvironment(), sourceSessionId: sessionId, createdAfter })
    ));
    if (listed === null) return [];
    if (listed.length > AUTOMATION_RUN_ARTIFACT_LIMIT) {
      console.warn("agent run artifacts truncated", { orgId, sessionId, delivered: listed.length, limit: AUTOMATION_RUN_ARTIFACT_LIMIT });
    }
    const files = await prepareOutboundFiles(listed.slice(0, AUTOMATION_RUN_ARTIFACT_LIMIT), async artifact => {
      try {
        return { filename: artifact.filename, mediaType: artifact.mediaType, bytes: await downloadChatArtifact(artifact) };
      } catch (cause) {
        console.warn("agent run artifact skipped", { orgId, sessionId, callId: artifact.callId, cause });
        return null;
      }
    });
    return files.filter(file => file !== null);
  } catch (cause) {
    console.warn("agent run artifacts unavailable", { orgId, sessionId, cause });
    return [];
  }
}

export interface AutomationDestinationDeliveryResult {
  receipt?: string;
  retryable?: true;
  errorCode?: string;
  errorMessage?: string;
}

export interface AutomationDefinitionDeliveryDependencies {
  claim(input: { orgId: string; deliveryId: string }): Promise<(AutomationDefinitionDelivery & { claimToken?: string }) | null>;
  settle(input: { orgId: string; deliveryId: string; claimToken?: string; status: "delivered" | "failed"; receipt?: string; errorCode?: string; errorMessage?: string }): Promise<boolean>;
  retry(input: { orgId: string; deliveryId: string; claimToken?: string; errorCode: string; errorMessage: string }): Promise<boolean>;
}

export function createAutomationDestinationDeliveryRegistry(adapters: AutomationDestinationDeliveryAdapter[]) {
  const available = new Map<string, AutomationDestinationDeliveryAdapter>();
  for (const adapter of adapters) {
    const key = `${adapter.type}:${adapter.version}`;
    if (available.has(key)) throw new Error(`duplicate agent delivery adapter ${key}`);
    available.set(key, adapter);
  }
  return {
    resolve(destination: AutomationDestinationConfig) {
      return available.get(`${destination.type}:${destination.version}`) ?? null;
    }
  };
}

function target(destination: AutomationDestinationConfig): string {
  const value = destination.config;
  if (!value || typeof value !== "object" || typeof (value as { target?: unknown }).target !== "string") {
    throw new Error("destination target is unavailable");
  }
  return (value as { target: string }).target;
}

export interface DirectAutomationDestinationDependencies {
  authorize(orgId: string, owner: { clerkUserId: string; clerkOrganizationId: string }): Promise<void>;
  nativeSlack(input: NativeSlackAutomationDelivery): Promise<AutomationDestinationDeliveryResult>;
  executor(input: ExecutorAutomationDelivery): Promise<{ receipt: string }>;
  webhook?(input: WebhookAutomationDelivery): Promise<AutomationDestinationDeliveryResult>;
}

const directDependencies: DirectAutomationDestinationDependencies = {
  authorize: authorizeAutomationMemberOrganization,
  nativeSlack: deliverAutomationThroughNativeSlack,
  executor: deliverAutomationThroughExecutor,
  webhook: deliverAutomationThroughWebhook
};

interface WebhookAutomationDelivery {
  config: { sealedUrl: string; host: string; format: string; sealedSecret?: string };
  body: string;
  deliveryKey: string;
  now?: Date;
  post?: typeof postToPublicUrl;
}

/** The body an outgoing webhook receives, in the shape its service reads. */
export function webhookPresentation(input: { automationId: string; automationName: string; canonicalResult: string; format: string; runId?: string; conversationUrl?: string | null }): string {
  const text = slackMrkdwnToMarkdown(input.canonicalResult);
  const name = input.automationName.replace(/\s+/gu, " ").trim();
  if (input.format === "discord") {
    let content = `**${name}**\n${text}`;
    if (content.length > 2000) {
      if (!input.conversationUrl) throw new DestinationNeedsOwnerError("A long Discord report needs a full report link. Set the console URL before retrying.");
      const footer = `\n\nReport shortened. [Full report](${input.conversationUrl})`;
      if (footer.length >= 2000) throw new DestinationNeedsOwnerError("The full report link is too long for Discord. Check the console URL before retrying.");
      content = content.slice(0, 2000 - footer.length).replace(/[\uD800-\uDBFF]$/u, "") + footer;
    }
    return JSON.stringify({ content, allowed_mentions: { parse: [] } });
  }
  if (input.format === "slack") return JSON.stringify({ text: `*${name}*\n${input.canonicalResult}` });
  if (input.format === "teams") return JSON.stringify({ text: `**${name}**\n\n${text}` });
  return JSON.stringify({ type: "agent.result", agent: { id: input.automationId, name }, result: text,
    ...(input.conversationUrl ? { url: input.conversationUrl } : {}) });
}

/**
 * Posts one result to an outgoing webhook. The id header is the delivery key,
 * so a receiver can drop a repeat; a JSON receiver is expected to, and gets
 * retried after an error. A chat service's incoming webhook does not dedupe,
 * so an answer that may have been received is never sent again. A signing
 * secret signs the body the Standard Webhooks way.
 */
export async function deliverAutomationThroughWebhook(input: WebhookAutomationDelivery): Promise<AutomationDestinationDeliveryResult> {
  const now = input.now ?? new Date();
  const id = input.deliveryKey.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 200);
  const timestamp = String(Math.floor(now.getTime() / 1000));
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "Puffle-Agent-Webhook/1", "webhook-id": id, "webhook-timestamp": timestamp };
  if (input.config.sealedSecret) {
    const key = Buffer.from(open(input.config.sealedSecret).replace(/^whsec_/u, ""), "base64");
    headers["webhook-signature"] = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${input.body}`).digest("base64")}`;
  }
  const idempotent = input.config.format === "json";
  let status: number;
  try {
    status = (await (input.post ?? postToPublicUrl)(open(input.config.sealedUrl), headers, input.body)).status;
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "the webhook could not be reached";
    if (/private network|has to be https|dns/iu.test(message)) throw new DestinationNeedsOwnerError(`The webhook at ${input.config.host} cannot be used: ${message}`);
    if (idempotent) return { retryable: true, errorCode: "webhook_unreachable", errorMessage: `The webhook at ${input.config.host} did not answer; Puffle will try again with the same delivery id.` };
    throw new Error(`The webhook at ${input.config.host} did not confirm the result, so it may not have arrived. Puffle does not send it again, so it can never arrive twice.`);
  }
  if (status >= 200 && status < 300) return { receipt: `webhook:${input.config.host}:${status}` };
  if (status === 429 || (idempotent && status >= 500)) {
    return { retryable: true, errorCode: `webhook_http_${status}`, errorMessage: `The webhook at ${input.config.host} answered ${status}; Puffle will try again with the same delivery id.` };
  }
  if (status >= 500) throw new Error(`The webhook at ${input.config.host} answered ${status}, so the result may not have arrived. Puffle does not send it again.`);
  throw new DestinationNeedsOwnerError(`The webhook at ${input.config.host} refused the result with HTTP ${status}. Check the URL and the receiver, then run the agent again.`);
}

interface NativeSlackAutomationDelivery {
  orgId: string;
  workspace: string;
  target: string;
  threadTs?: string;
  body: string;
  files?: SlackOutboundFile[];
  deliveryKey: string;
  identity?: SlackMessageIdentity;
}

interface ExecutorAutomationDelivery {
  orgId: string;
  /** The run being delivered, so a send it made itself after approval counts. */
  runId?: string;
  owner: AutomationDefinitionOwner;
  channel: "slack" | "email";
  target: string;
  threadTs?: string;
  connection?: string;
  subject?: string;
  body: string;
  deliveryKey: string;
  identity?: SlackMessageIdentity;
}

function automationDeliveryContext(input: ExecutorAutomationDelivery): OrgScopedContext {
  return {
    session: {
      id: input.deliveryKey,
      turn: { id: input.deliveryKey },
      auth: {
        current: {
          authenticator: "automation",
          principalId: input.connection ? `clerk:${input.owner.principalId}` : "automation-delivery",
          principalType: input.connection ? "user" : "service",
          attributes: {
            orgId: input.orgId,
            clerkUserId: input.owner.principalId,
            clerkOrganizationId: input.owner.clerkOrganizationId
          }
        }
      }
    }
  };
}

/**
 * A delivery the owner can make work: no account can send there, more than
 * one could, or the account's send action is not allowed for unattended use.
 * It settles with its own code and a plain fix instead of paging operators.
 */
export class DestinationNeedsOwnerError extends Error {}

const DESTINATION_NEEDS_OWNER = "destination_needs_owner";

function executorDeliveryReceipt(run: ExecutorRun, deliveryKey: string): { receipt: string } {
  if (run.status === "needs_approval") {
    const action = run.actionLabel?.trim() || "its send action";
    const account = run.accountLabel?.trim() ? ` for ${run.accountLabel.trim()}` : "";
    throw new DestinationNeedsOwnerError(`Delivery needs permission to run ${action}${account}. In Plugins, set that action to Always allow, then run the agent again.`);
  }
  if (run.status !== "completed") throw new Error(`executor delivery ${run.status}`);
  const envelope = deliveryRecord(run.result);
  if (envelope === null) throw new Error("executor destination delivery failed");
  const values = [envelope];
  const structured = deliveryRecord(envelope.structuredContent);
  if (structured !== null) values.push(structured);
  if (Array.isArray(envelope.content)) for (const part of envelope.content) {
    const text = deliveryRecord(part)?.text;
    if (typeof text !== "string") continue;
    try { const decoded = deliveryRecord(JSON.parse(text)); if (decoded !== null) values.push(decoded); } catch { /* Text-only acknowledgements remain MCP results. */ }
  }
  const records = values.flatMap(value => [value, deliveryRecord(value.data)].filter(value => value !== null));
  if (records.some(value => value.isError === true || value.ok === false || value.success === false || value.successful === false
    || value.error !== undefined && value.error !== null && value.error !== false && value.error !== "")) {
    throw new Error("executor destination delivery failed");
  }
  const receipts = records.flatMap(value => [value.receipt, value.id, value.messageId, value.message_id, value.ts]);
  const receipt = receipts.find(value => typeof value === "string" && value.length > 0);
  if (typeof receipt !== "string" && !Array.isArray(envelope.content)
    && !values.some(value => value.ok === true || value.success === true || value.successful === true)) {
    throw new Error("executor destination delivery failed");
  }
  return { receipt: typeof receipt === "string" ? receipt.slice(0, 320) : deliveryKey };
}

function deliveryRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function deliveryArguments(schemaValue: unknown, input: ExecutorAutomationDelivery): Record<string, unknown> | null {
  const schema = deliveryRecord(schemaValue);
  if (Array.isArray(schema?.anyOf)) {
    const variants = schema.anyOf.map(variant => deliveryArguments(variant, input)).filter(value => value !== null);
    return variants.length === 1 ? variants[0]! : null;
  }
  const properties = deliveryRecord(schema?.properties);
  if (schema === null || properties === null) return null;
  // The SDK publishes account operations as { accountId: <literal>, input }.
  // Only a single live account variant may supply the sender identity.
  if (Object.hasOwn(properties, "accountId") && Object.hasOwn(properties, "input")) {
    const account = deliveryRecord(properties.accountId)?.const;
    const args = deliveryArguments(properties.input, input);
    return typeof account === "string" && args !== null ? { accountId: account, input: args } : null;
  }
  const args: Record<string, unknown> = {};
  const assign = (names: string[], value: unknown) => {
    const key = names.find(name => Object.hasOwn(properties, name));
    if (key === undefined) return false;
    args[key] = deliveryRecord(properties[key])?.type === "array" && !Array.isArray(value) ? [value] : value;
    return true;
  };
  const hasTarget = input.channel === "email"
    ? assign(["to", "recipient", "recipients", "recipient_email", "to_email", "email", "email_address"], input.target)
    : assign(["channel", "channel_id", "conversation", "conversation_id", "chat_id", "target"], input.target);
  const hasBody = assign(["text", "body", "content", "message", "message_text"], input.body);
  const hasThread = input.channel !== "slack" || input.threadTs === undefined || assign(["thread_ts", "threadTs"], input.threadTs);
  if (input.channel === "slack" && input.identity !== undefined) {
    assign(["username"], input.identity.name);
    if (input.identity.avatarUrl !== undefined) assign(["icon_url"], input.identity.avatarUrl);
  }
  if (input.channel === "email" && input.subject !== undefined) assign(["subject", "title"], input.subject);
  assign(["idempotency_key", "idempotencyKey", "client_message_id", "clientMessageId"], input.deliveryKey);
  const required = schema.required ?? [];
  if (!hasTarget || !hasBody || !hasThread || !Array.isArray(required)
    || required.some(key => typeof key !== "string" || !Object.hasOwn(args, key))) return null;
  return args;
}

/**
 * An email subject that tells one agent's results from another's: the agent's
 * name and the result's first line, without markdown, as one bounded line.
 */
export function automationDeliveryTitle(agentName: string, result: string): string {
  const name = agentName.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 80) || "Puffle agent";
  const first = result.split("\n").map(line => line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/u, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~]+/gu, "")
    .replace(/\s+/gu, " ").trim()).find(line => line.length > 0) ?? "";
  const headline = first.length > 100 ? `${first.slice(0, 99).trimEnd()}…` : first;
  if (headline.length === 0) return name;
  return headline.toLowerCase().includes(name.toLowerCase()) ? headline : `${name}: ${headline}`;
}

/** The one account and send action a destination resolves to, and its saved permission. */
async function selectExecutorDestinationSender(ctx: OrgScopedContext, input: ExecutorAutomationDelivery) {
  const inventory = await executorInventory(ctx, { includeTools: false });
  if (inventory.status !== "ready") throw new Error("destination_connector_unavailable");
  const connections: { integration: string; owner: "org" | "user"; name: string; connection: string; identity: string | undefined }[] = [];
  for (const integration of inventory.integrations) for (const connection of integration.connections) {
    const owner = connection.owner;
    if (owner !== "org" && owner !== "user" || connection.invocationEnabled === false) continue;
    const path = `${integration.slug}.${owner}.${connection.name}`;
    if (input.connection ? path !== input.connection : owner !== "org") continue;
    connections.push({ integration: integration.slug, owner, name: connection.name, connection: path, identity: connection.identity });
  }
  const candidates: { connection: string; owner: "org" | "user"; name: string; identity: string | undefined; tool: ExecutorIntegrationTool }[] = [];
  const provider = input.channel === "email" ? /(email|mail|gmail|outlook)/iu : /slack/iu;
  let catalogUnavailable = false;
  for (let offset = 0; offset < connections.length; offset += 4) {
    await Promise.all(connections.slice(offset, offset + 4).map(async connection => {
      const catalog = await executorIntegrationTools(ctx, connection.integration, {
        owner: connection.owner, connection: connection.name
      });
      if (catalog.status !== "ready") { catalogUnavailable = true; return; }
      for (const tool of catalog.tools) if (tool.readOnly !== true
        && !/draft/iu.test(tool.name)
        && provider.test(`${connection.connection} ${tool.name} ${tool.description ?? ""}`)
        && /(send|post|create)/iu.test(`${tool.name} ${tool.description ?? ""}`)) {
        candidates.push({ connection: connection.connection, owner: connection.owner, name: connection.name, identity: connection.identity, tool });
      }
    }));
  }
  const senders = new Set(candidates.map(candidate => candidate.connection));
  // An unreadable catalog is an outage, not a missing account: keep it reportable.
  if (senders.size === 0 && catalogUnavailable) throw new Error("destination_connector_unavailable");
  if (senders.size === 0) throw new DestinationNeedsOwnerError(input.connection
    ? "The account chosen for this destination is not connected or cannot send. Reconnect it in Plugins or choose another account in the agent's destination."
    : "No shared account can send to this destination. Connect one in Plugins, or choose your own account in the agent's destination.");
  if (senders.size !== 1) throw new DestinationNeedsOwnerError("More than one connected account can send to this destination. Choose one in the agent's destination.");
  const exactSlack = input.channel === "slack" ? candidates.filter(candidate => candidate.tool.name.split(".").at(-1) === "slack_send_message") : [];
  const supported = (exactSlack.length > 0 ? exactSlack : candidates).flatMap(candidate => {
    const args = deliveryArguments(candidate.tool.inputSchema, input);
    return args === null ? [] : [{ ...candidate, arguments: args }];
  });
  if (supported.length === 0) throw new Error("destination_tool_schema_unsupported");
  if (supported.length !== 1) throw new Error("destination_tool_ambiguous");
  const selected = supported[0]!;
  const permission = selected.tool.permissions?.find(rule => rule.owner === selected.owner && rule.connection === selected.name)?.action;
  return { selected, permission };
}

/** A destination whose send asks the owner each time, so the run sends it itself where the owner can approve it. */
export interface AutomationApprovalSend { readonly target: string; readonly connection: string; readonly tool: string; readonly subject: string;
  readonly reportDeliveryKey?: string; readonly arguments?: Record<string, unknown> }

/**
 * The email destinations whose send action is set to ask first. Delivery runs
 * after the run, where nobody can answer a card, so for these the run sends
 * the result itself and the ordinary approval card asks the owner.
 */
export async function automationDestinationsNeedingApproval(input: {
  orgId: string; owner: AutomationDefinitionOwner; runId: string; automationName: string; destinations: readonly AutomationDestinationConfig[]; report?: string;
}): Promise<AutomationApprovalSend[]> {
  const sends: AutomationApprovalSend[] = [];
  for (const destination of input.destinations) {
    if (destination.type !== "email") continue;
    const config = destination.config as { connection?: unknown };
    const probe: ExecutorAutomationDelivery = { orgId: input.orgId, owner: input.owner, channel: "email", target: target(destination),
      ...(typeof config.connection === "string" ? { connection: config.connection } : {}),
      subject: input.automationName, body: input.report ?? "The agent's report.", deliveryKey: `approval-check:${input.runId}:${destination.destinationId}` };
    try {
      await authorizeAutomationMemberOrganization(input.orgId, { clerkUserId: input.owner.principalId, clerkOrganizationId: input.owner.clerkOrganizationId });
      const { selected, permission } = await selectExecutorDestinationSender(automationDeliveryContext(probe), probe);
      if (permission === "require_approval") sends.push({ target: probe.target, connection: selected.connection, tool: selected.tool.name, subject: input.automationName,
        reportDeliveryKey: `automation-definition:${input.runId}:${destination.destinationId}`, arguments: selected.arguments });
    } catch {
      // Delivery reports an unusable destination itself; the run is not blocked here.
    }
  }
  return sends;
}

/**
 * The send this run made itself to a destination that asks first, once the
 * owner approved it: same account, same action, the destination among its
 * arguments, completed after the run started.
 */
async function approvedRunSend(input: ExecutorAutomationDelivery, connection: string, tool: string): Promise<string | null> {
  const runId = input.runId;
  if (!runId) return null;
  return await withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
    const rows = await query<{ final_output: string | null }>("SELECT final_output FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2", [input.orgId, runId]);
    if (!rows[0]?.final_output) throw new DestinationNeedsOwnerError("The saved report is unavailable. No additional email was sent.");
    return findApprovedRunSend({ orgId: input.orgId, runId, connection, tool, target: input.target,
      deliveryKey: input.deliveryKey, reports: [rows[0].final_output, slackMrkdwnToMarkdown(rows[0].final_output), input.body] });
  })) ?? null;
}

/*
 * Whether a recorded operation names $5 as a recipient. Connectors take their
 * fields at the top level or nested the way Executor v2 sends them
 * ({ accountId, input: { recipient_email } }, or under input.body), so each
 * recipient field is read at those places and nowhere deeper, where a key
 * like email could name the sender.
 * Whole addresses only: not-team@example.test is not team@example.test.
 */
const RECIPIENT_MATCH = `EXISTS (SELECT 1 FROM unnest(ARRAY['to','recipient','recipient_email','recipients','to_email','email']) AS field(name),
    unnest(ARRAY['$.','$.input.','$.input.body.']) AS place(prefix),
    jsonb_path_query(op.fixed_operation->'arguments', ('lax ' || place.prefix || field.name)::jsonpath) AS found(value)
  WHERE lower($5) = ANY(regexp_split_to_array(lower(CASE WHEN jsonb_typeof(found.value)='string' THEN found.value#>>'{}' ELSE found.value::text END),
    '[\\s,;<>"\\[\\]()]+')))`;

/** Actual code invocations, retained before dispatch, not references inferred from model code. */
async function runtimeReportIdentityRequired(input: { orgId: string; runId: string }): Promise<boolean> {
  const rows = await query<{ required: boolean }>(`SELECT result_repair_state ? 'reportDeliveryVersion' AS required
    FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2`, [input.orgId, input.runId]);
  return rows[0]?.required === true;
}

async function observedRunSends(input: { orgId: string; runId: string; connection: string; tool: string; target: string }) {
  const target = automationEmailTargetFingerprint(input);
  const reference = JSON.stringify([{ runId: input.runId, targetFingerprints: [target] }]);
  const rows = await query<{ run_key: string; owner_key: string; agent_id: string; operation_fingerprint: string; target_fingerprints: unknown; body_fingerprints: unknown; delivery_key: string | null; pending: boolean; confirmed: boolean }>(
    `SELECT op.run_key,op.owner_key,run.agent_id,reference.value->>'operationFingerprint' AS operation_fingerprint,
       reference.value->'targetFingerprints' AS target_fingerprints, reference.value->'bodyFingerprints' AS body_fingerprints, reference.value->>'reportDeliveryKey' AS delivery_key,
       EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(run.result_repair_state->'connectorOperations')='object'
         THEN run.result_repair_state->'connectorOperations' ELSE '{}'::jsonb END) operation(key,value)
         WHERE (operation.value->>'operationFingerprint'=reference.value->>'operationFingerprint'
           OR operation.value->>'reportDeliveryKey'=reference.value->>'reportDeliveryKey') AND operation.value->>'state'='pending') AS pending,
       EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(run.result_repair_state->'connectorOperations')='object'
         THEN run.result_repair_state->'connectorOperations' ELSE '{}'::jsonb END) operation(key,value)
         WHERE operation.value->>'state'='confirmed' AND operation.value->>'reportDeliveryKey'=reference.value->>'reportDeliveryKey') AS confirmed
       FROM executor_runs op
       JOIN automation_definition_runs run ON run.org_id=op.org_id AND run.run_id=$2
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(op.invocation_summary->'sendReferences')='array'
         THEN op.invocation_summary->'sendReferences' ELSE '[]'::jsonb END) reference(value)
      WHERE op.org_id=$1 AND op.invocation_summary ? 'sendReferences'
        AND (op.invocation_summary->'sendReferences') @> $3::jsonb
        AND reference.value @> ($3::jsonb->0)
        AND op.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
        AND (reference.value->>'recordedAt')::timestamptz>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
      ORDER BY (reference.value->>'recordedAt')::timestamptz DESC`, [input.orgId, input.runId, reference]);
  return rows.filter(row => typeof row.agent_id === "string" && row.owner_key === executorRunScope({ orgId: input.orgId,
    principalType: "service", principalId: `automation:${row.agent_id}` }).ownerKey
    && /^[a-f0-9]{64}$/u.test(row.operation_fingerprint) && Array.isArray(row.target_fingerprints) && row.target_fingerprints.includes(target));
}

/** Older code calls cannot prove a recipient, so they fence resending without claiming delivery. */
async function unrecordedCodeSend(input: { orgId: string; runId: string; connection: string; tool: string }): Promise<boolean> {
  const unknown = await query<{ owner_key: string; agent_id: string }>(`SELECT code.owner_key,run.agent_id
      FROM automation_definition_runs run JOIN executor_runs code ON code.org_id=run.org_id
      CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(run.result_repair_state->'connectorOperations')='object'
        THEN run.result_repair_state->'connectorOperations' ELSE '{}'::jsonb END) operation(key,value)
      WHERE run.org_id=$1 AND run.run_id=$2 AND code.fixed_operation IS NULL
        AND code.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
        AND regexp_replace(code.run_key, ':[^:]*$', '')=operation.value->>'outerCallId'
        AND operation.value->>'state' IN ('confirmed','pending') AND operation.value->'label'->>'connection'=$3 AND operation.value->'label'->>'tool'=$4
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(code.invocation_summary->'sendReferences')='array'
          THEN code.invocation_summary->'sendReferences' ELSE '[]'::jsonb END) reference(value)
          WHERE reference.value->>'runId'=$2 AND reference.value->>'operationFingerprint'=operation.value->>'operationFingerprint'
            AND jsonb_typeof(reference.value->'targetFingerprints')='array')`, [input.orgId, input.runId, input.connection, input.tool]);
  return unknown.some(row => row.owner_key === executorRunScope({ orgId: input.orgId, principalType: "service",
    principalId: `automation:${row.agent_id}` }).ownerKey);
}

/** A recorded attempt, or an older sender whose recipient is unknown, prevents repair from blindly asking again. */
export async function findAttemptedRunSend(input: { orgId: string; runId: string; connection: string; tool: string; target: string; reports: readonly string[]; deliveryKey?: string }): Promise<boolean> {
  const runtimeIdentity = await runtimeReportIdentityRequired(input);
  const reports = new Set(input.reports.map(automationEmailBodyFingerprint));
  const rows = await query<{ fixed_operation: { arguments: unknown; reportDeliveryKey?: string } }>(
    `SELECT op.fixed_operation FROM executor_runs op
       JOIN automation_definition_runs run ON run.org_id=op.org_id AND run.run_id=$2 AND run.session_id=op.source_session_id
      WHERE op.org_id=$1 AND op.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
        AND op.fixed_operation->>'connection'=$3 AND op.fixed_operation->>'tool'=$4
        AND jsonb_typeof(op.fixed_operation->'arguments')='object'
        AND ${RECIPIENT_MATCH}
      `,
    [input.orgId, input.runId, input.connection, input.tool, input.target]);
  return rows.some(row => {
    if (row.fixed_operation.reportDeliveryKey) return row.fixed_operation.reportDeliveryKey === input.deliveryKey;
    if (runtimeIdentity) return false;
    const bodies = automationEmailBodyFingerprints(row.fixed_operation.arguments);
    return bodies.length === 0 || bodies.some(body => reports.has(body));
  }) || (await observedRunSends(input)).some(row => row.delivery_key ? row.delivery_key === input.deliveryKey
    : !runtimeIdentity && (!Array.isArray(row.body_fingerprints) || row.body_fingerprints.length === 0 || row.body_fingerprints.some(body => reports.has(body))))
    || !runtimeIdentity && await unrecordedCodeSend(input);
}

/**
 * The first destination that asks the owner before each send and that this run
 * never tried to send to. The run is told to make that send itself; one that
 * skipped it (measured on Preview: a complete report returned as failed) left
 * the owner with no card. Bounded like the lookup at the run's start.
 */
export async function unsentApprovalSend(run: Pick<AutomationDefinitionRun, "orgId" | "runId" | "definition">, report: string,
  excludedDeliveryKeys: readonly string[] = []): Promise<AutomationApprovalSend | null> {
  const sends = await Promise.race([
    automationDestinationsNeedingApproval({ orgId: run.orgId, owner: run.definition.owner, runId: run.runId,
      automationName: run.definition.name, destinations: run.definition.destinations, report }).catch(() => []),
    new Promise<[]>(resolve => setTimeout(() => resolve([]), 10_000).unref?.())
  ]);
  for (const send of sends) {
    if (send.reportDeliveryKey && excludedDeliveryKeys.includes(send.reportDeliveryKey)) continue;
    const attempted = await withActiveTenant(run.orgId, tenant => withTenant(tenant, () =>
      findAttemptedRunSend({ orgId: run.orgId, runId: run.runId, connection: send.connection, tool: send.tool, target: send.target,
        deliveryKey: send.reportDeliveryKey, reports: [report, slackMrkdwnToMarkdown(report), automationAgentDeliveryText(run.definition.name,
          slackMrkdwnToMarkdown(report), automationAgentMention(run.definition.name))] })));
    if (attempted === false) return send;
  }
  return null;
}

/** The lookup behind approvedRunSend, in the caller's tenant database. */
export async function findApprovedRunSend(input: { orgId: string; runId: string; connection: string; tool: string; target: string; reports: readonly string[]; deliveryKey?: string }): Promise<string | null> {
  if (await runtimeReportIdentityRequired(input)) {
    const observed = input.deliveryKey === undefined ? [] : (await observedRunSends(input)).filter(row => row.delivery_key === input.deliveryKey);
    const confirmed = observed.find(row => row.confirmed);
    if (confirmed) return confirmed.run_key;
    if (observed.some(row => row.pending)) throw new DestinationNeedsOwnerError("The provider has not confirmed this report email. Check Sent mail before retrying. No additional email was sent.");
    return null;
  }
  const reports = new Set(input.reports.map(automationEmailBodyFingerprint));
  const matchesReport = (arguments_: unknown) => automationEmailBodyFingerprints(arguments_).some(body => reports.has(body));
  // Runs of one agent share a session, so a send counts only when it started
  // after this run was claimed. The claim time comes from the database's own
  // clock, like a call's start, so app clock drift cannot move the line.
  // The operation is recorded on the call that parked for approval. After the
  // owner approves, the run repeats that call and the repeat is what completes,
  // so a completed call counts when it ran the same program (code
  // fingerprint) as a recorded send to this address, and the provider
  // reported no failure.
  const rows = await query<{ run_key: string; fixed_operation: { arguments: Record<string, unknown>; reportDeliveryKey?: string } }>(
    `SELECT sent.run_key,op.fixed_operation FROM executor_runs sent
       JOIN automation_definition_runs run ON run.org_id=sent.org_id AND run.run_id=$2 AND run.session_id=sent.source_session_id
       JOIN executor_runs op ON op.org_id=sent.org_id AND op.owner_key=sent.owner_key AND op.source_session_id=sent.source_session_id
         AND (op.run_key=sent.run_key OR op.code_fingerprint=sent.code_fingerprint)
      WHERE sent.org_id=$1 AND sent.state='completed' AND sent.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
        AND COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(sent.connected_service_failures)='array' THEN sent.connected_service_failures END),0)=0
        AND op.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
            AND op.fixed_operation->>'connection'=$3 AND op.fixed_operation->>'tool'=$4
            AND ${RECIPIENT_MATCH}
      ORDER BY sent.settled_at DESC`,
    [input.orgId, input.runId, input.connection, input.tool, input.target]);
  const completed = rows.find(row => !row.fixed_operation.reportDeliveryKey && matchesReport(row.fixed_operation.arguments));
  if (completed) return completed.run_key;
  // The run's connector journal is the other record of a send: every write the
  // provider confirmed, by the fingerprint of its connection, tool and
  // arguments, whichever call carried it. A recorded send to this address
  // whose operation the journal confirmed went out.
  const recorded = await query<{ run_key: string; fixed_operation: { connection: string; tool: string; arguments: Record<string, unknown>; reportDeliveryKey?: string } }>(
    `SELECT op.run_key, op.fixed_operation FROM executor_runs op
       JOIN automation_definition_runs run ON run.org_id=op.org_id AND run.run_id=$2 AND run.session_id=op.source_session_id
      WHERE op.org_id=$1 AND op.started_at>=COALESCE((run.result_repair_state->>'sendsSince')::timestamptz,run.claim_recorded_at,run.started_at)
        AND op.fixed_operation->>'connection'=$3 AND op.fixed_operation->>'tool'=$4
        AND jsonb_typeof(op.fixed_operation->'arguments')='object'
        AND ${RECIPIENT_MATCH}
      ORDER BY op.started_at DESC`,
    [input.orgId, input.runId, input.connection, input.tool, input.target]);
  const observed = await observedRunSends(input);
  const confirmed = await confirmedAutomationOperationFingerprints(input.orgId, input.runId);
  const sent = recorded.find(row => !row.fixed_operation.reportDeliveryKey && matchesReport(row.fixed_operation.arguments) && confirmed.has(automationOperationFingerprint({
    connection: row.fixed_operation.connection, tool: row.fixed_operation.tool, arguments: row.fixed_operation.arguments })));
  const receipt = sent?.run_key ?? observed.find(row => confirmed.has(row.operation_fingerprint)
    && (input.deliveryKey !== undefined && row.delivery_key === input.deliveryKey
      || !row.delivery_key && Array.isArray(row.body_fingerprints) && row.body_fingerprints.some(body => reports.has(body))))?.run_key;
  if (receipt) return receipt;
  if (observed.some(row => (!row.delivery_key || row.delivery_key === input.deliveryKey)
    && (row.pending || confirmed.has(row.operation_fingerprint))
    && (!Array.isArray(row.body_fingerprints) || row.body_fingerprints.length === 0
      || row.pending && (row.body_fingerprints.some(body => reports.has(body))
        || input.deliveryKey !== undefined && row.delivery_key === input.deliveryKey)))) {
    throw new DestinationNeedsOwnerError("The provider has not confirmed the run's email, so it may already have arrived. Check Sent mail before retrying. No additional email was sent.");
  }
  if (await unrecordedCodeSend(input)) {
    throw new DestinationNeedsOwnerError("A code call may already have sent this email, but its older receipt does not identify the recipient. Check the run and Sent mail before retrying. No additional email was sent.");
  }
  return null;
}

/** Reconcile a saved report before asking the live catalog to choose a sender. */
export async function findSavedRuntimeReportSend(input: { orgId: string; runId: string; deliveryKey: string; target: string }): Promise<string | null> {
  const rows = await query<{ result_repair_state: AutomationDefinitionResultRepairState | null }>(
    "SELECT result_repair_state FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2", [input.orgId, input.runId]);
  const state = rows[0]?.result_repair_state;
  const send = state?.reportSendDestinations?.[input.deliveryKey]
    ?? (state?.reportSend?.reportDeliveryKey === input.deliveryKey ? state.reportSend : undefined);
  if (send === undefined) return null;
  if (typeof send.connection !== "string" || typeof send.tool !== "string" || send.target !== input.target) {
    throw new DestinationNeedsOwnerError("The saved report destination could not be verified. No additional email was sent.");
  }
  return findApprovedRunSend({ ...input, connection: send.connection, tool: send.tool, reports: [] });
}

async function deliverAutomationThroughExecutor(input: ExecutorAutomationDelivery): Promise<{ receipt: string }> {
  const ctx = automationDeliveryContext(input);
  const callId = `automation-delivery:${input.deliveryKey}`;
  const retained = await readExecutorCallOutcome(ctx, callId);
  if (retained !== null) return executorDeliveryReceipt(retained, input.deliveryKey);
  if (input.channel === "email" && input.runId) {
    const sent = await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => findSavedRuntimeReportSend({
      orgId: input.orgId, runId: input.runId!, deliveryKey: input.deliveryKey, target: input.target
    })));
    if (sent) return { receipt: `run-send:${sent}` };
  }
  const { selected, permission } = await selectExecutorDestinationSender(ctx, input);
  // Delivery has no conversation to show an approval card in. A send set to
  // ask first is made by the run itself, where its card asks the owner. That
  // send counts whatever the permission is now: answering its card with
  // Always run changes the rule, and must not add a second copy.
  if (input.channel === "email") {
    const sent = await approvedRunSend(input, selected.connection, selected.tool.name);
    if (sent !== null) return { receipt: `run-send:${sent}` };
  }
  if (permission === "require_approval") {
    throw new DestinationNeedsOwnerError(`This result was not emailed to ${input.target}: sending it asks for approval each time, and the run's send was not approved. Approve the card when the next run asks, or set ${selected.tool.name} to Always allow in Plugins.`);
  }
  if (permission === "block") throw new DestinationNeedsOwnerError(`Delivery is blocked because ${selected.tool.name} is set to never run for this account. Allow it in Plugins to deliver here.`);
  const outcome = await runExecutorOperation(ctx, {
    connection: selected.connection, tool: selected.tool.name, arguments: selected.arguments
  }, callId, selected.identity === undefined ? {} : { expectedConnectionIdentity: selected.identity });
  if (outcome.status !== "attempted") throw new Error(outcome.status === "not_started" ? outcome.message : "executor destination runtime failed");
  if (outcome.effect !== "write") throw new Error("destination operation is no longer a sender");
  return executorDeliveryReceipt(outcome.run, input.deliveryKey);
}

type NativeSlackSend = (input: NativeSlackAutomationDelivery) => Promise<Awaited<ReturnType<typeof deliverSlackMessage>> | null>;

const sendThroughTenantSlack: NativeSlackSend = input => withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
  const body = await nativeSlackPresentation(input.orgId, input.workspace, input.body);
  return deliverSlackMessage(input.orgId, {
    workspace: input.workspace,
    target: input.target,
    body,
    deliveryKey: input.deliveryKey,
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    ...(input.threadTs === undefined ? {} : { threadTs: input.threadTs }),
    ...(input.files === undefined ? {} : { files: input.files })
  });
}));

/** The line that replaces attachments a Slack app without files:write cannot send. */
export function slackFilesNotSentLine(files: readonly Pick<SlackOutboundFile, "filename">[]): string {
  const names = files.map(file => `\`${file.filename.replace(/[`\n]/gu, "")}\``).join(", ");
  return `_Not attached: ${names}. This Slack app is not allowed to send files (it needs the files:write scope). The ${files.length === 1 ? "file is" : "files are"} in the agent's run in Puffle._`;
}

export async function deliverAutomationThroughNativeSlack(input: NativeSlackAutomationDelivery, send: NativeSlackSend = sendThroughTenantSlack): Promise<AutomationDestinationDeliveryResult> {
  let result = await send(input);
  // Slack refuses a file before anything is posted, so the text has not
  // reached the channel. It goes out alone, under its own key, saying which
  // files stayed behind, instead of the whole result failing.
  if (result !== null && !result.ok && result.code === "slack_files_scope_missing" && input.files !== undefined && input.files.length > 0) {
    const { files, ...text } = input;
    result = await send({ ...text, body: `${input.body}\n${slackFilesNotSentLine(files)}`, deliveryKey: `${input.deliveryKey}:without-files` });
  }
  if (result === null) throw new Error(`no active tenant named ${input.orgId}`);
  if (!result.ok) {
    if (result.status === "retryable") {
      return { retryable: true, errorCode: result.code, errorMessage: result.message };
    }
    throw new Error(result.code);
  }
  return { receipt: result.channelId !== null && result.messageId !== null
    ? `${result.channelId}:${result.messageId}`
    : result.messageId ?? input.deliveryKey };
}

/**
 * One canonical result serves every destination. Slack wants mrkdwn; email and
 * the console understand ordinary markdown, so this translates the Slack dialect
 * instead of asking the model to write a second copy.
 */
export function slackMrkdwnToMarkdown(value: string): string {
  // Markdown-authored results (email-only destinations) survive untouched:
  // only translate emphasis when definite mrkdwn markers are present.
  const mrkdwn = /<(https?:\/\/[^|>\s]+)\|[^<>|]+>/u.test(value) || /^•[ \t]+/mu.test(value);
  const convert = (part: string) => {
    let out = part
      .replace(/<(https?:\/\/[^|>\s]+)\|([^<>|]+)>/gu, "[$2]($1)")
      .replace(/^•[ \t]+/gmu, "- ");
    if (mrkdwn) out = out.replace(/(^|[^\w*])\*([^\n*]+)\*/gu, "$1**$2**");
    return out;
  };
  // Code spans and fences stay verbatim: their `*` is literal, not emphasis.
  return value.split(/(`[^`\n]*`|```[\s\S]*?```)/gu)
    .map((part, index) => index % 2 === 1 ? part : convert(part))
    .join("");
}

const SLACK_MENTION = /(^|[^A-Za-z0-9._%+<-])@([A-Za-z0-9][A-Za-z0-9._-]{0,79})/gu;
const SLACK_SPECIAL_MENTIONS = new Set(["channel", "everyone", "here"]);

function slackMentionNames(value: string): string[] {
  return [...new Set([...value.matchAll(SLACK_MENTION)]
    .map(match => match[2]!.toLowerCase())
    .filter(name => !SLACK_SPECIAL_MENTIONS.has(name)))].slice(0, 50);
}

function slackMentionId(name: string, members: readonly Pick<SlackMemberSummary, "slackUserId" | "displayName" | "realName">[]): string | null {
  const normalized = name.toLowerCase();
  const candidates = members.map(member => ({
    id: member.slackUserId,
    names: [member.displayName, member.realName]
      .filter((value): value is string => typeof value === "string")
      .map(value => value.trim().toLowerCase())
  }));
  const exact = new Set(candidates.filter(candidate => candidate.names.includes(normalized)).map(candidate => candidate.id));
  if (exact.size === 1) return [...exact][0]!;
  if (exact.size > 1 || normalized.length < 3) return null;
  const ids = new Set(candidates
    .filter(candidate => candidate.names.some(value => value.split(/\s+/u).some(part => part.startsWith(normalized))))
    .map(candidate => candidate.id));
  return ids.size === 1 ? [...ids][0]! : null;
}

function replaceSlackMentions(value: string, ids: ReadonlyMap<string, string>): string {
  return value.replace(SLACK_MENTION, (match, prefix: string, name: string) => {
    const id = ids.get(name.toLowerCase());
    return id === undefined ? match : `${prefix}<@${id}>`;
  });
}

async function nativeSlackPresentation(orgId: string, workspace: string, value: string): Promise<string> {
  const names = slackMentionNames(value);
  const snapshots = await Promise.allSettled(names.map(name =>
    slackMemberRegistrySync(orgId, workspace, { offset: 0, limit: 100, query: name })
  ));
  const ids = new Map<string, string>();
  for (const [index, result] of snapshots.entries()) {
    if (result.status === "rejected") continue;
    const name = names[index]!;
    const snapshot = result.value;
    if (snapshot?.state !== "complete" || snapshot.members == null || snapshot.matchingMemberCount !== snapshot.members.length) continue;
    const id = slackMentionId(name, snapshot.members);
    if (id !== null) ids.set(name, id);
  }
  return replaceSlackMentions(value, ids);
}

/** The console origin an automation links back to, which the whole app shares. */
export function automationConsoleOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  return consoleOrigin(env);
}

export function automationWebhookUrl(publicRouteId: string, env: NodeJS.ProcessEnv = process.env): string {
  const path = `/eve/v1/automations/webhooks/${encodeURIComponent(publicRouteId)}`;
  const origin = automationConsoleOrigin(env);
  return origin === null ? path : new URL(path, origin).toString();
}

/**
 * Results are written in Slack mrkdwn, but a model still slips in a markdown
 * link or a double-asterisk heading, which Slack shows as raw brackets and
 * stars. Those two are translated; code spans and fences stay verbatim.
 */
export function markdownToSlackMrkdwn(value: string): string {
  const convert = (part: string) => part
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()<>|]+(?:\([^\s()<>|]*\)[^\s()<>|]*)*)\)/gu,
      (_, text: string, url: string) => `<${url}|${text.replace(/[<>|]/gu, "")}>`)
    .replace(/\*\*([^\n*]+)\*\*/gu, "*$1*");
  return value.split(/(```[\s\S]*?```|`[^`\n]*`)/gu)
    .map((part, index) => index % 2 === 1 ? part : convert(part))
    .join("");
}

export function slackAutomationPresentation(input: {
  automationId: string;
  automationName: string;
  sessionId: string | null;
  canonicalResult: string;
  consoleOrigin: string | null;
  agentMention?: string;
}): string {
  const lines = [markdownToSlackMrkdwn(input.canonicalResult)];
  if (input.agentMention) lines.push(`Reply with ${input.agentMention} followed by your request to invoke this agent.`);
  if (input.consoleOrigin) {
    const origin = input.consoleOrigin.replace(/\/+$/, "");
    const automation = `<${origin}/agents/${encodeURIComponent(input.automationId)}|View agent>`;
    const session = input.sessionId === null
      ? null
      : `<${origin}/chats/${encodeURIComponent(input.sessionId)}|View session>`;
    lines.push(session === null ? automation : `${automation} · ${session}`);
  }
  return lines.join("\n");
}

export function createDirectAutomationDestinationDeliveryRegistry(dependencies: DirectAutomationDestinationDependencies = directDependencies) {
  const authorizeOwner = (orgId: string, owner: AutomationDefinitionOwner) => dependencies.authorize(orgId, {
    clerkUserId: owner.principalId,
    clerkOrganizationId: owner.clerkOrganizationId
  });
  return createAutomationDestinationDeliveryRegistry([
  {
    type: "slack",
    version: 1,
    present: input => slackAutomationPresentation(input),
    replyDestination(destination, conversation) {
      const saved = destination.config as { target: string; workspace?: string; connection?: string; threadTs?: string };
      const incoming = conversation.config as { target?: unknown; targetAliases?: unknown; workspace?: unknown; connection?: unknown; threadTs?: unknown };
      if (saved.workspace !== incoming.workspace || saved.connection !== incoming.connection
        || (saved.target !== incoming.target && (!Array.isArray(incoming.targetAliases) || !incoming.targetAliases.includes(saved.target)))
        || (saved.threadTs !== undefined && saved.threadTs !== incoming.threadTs)) return null;
      if (incoming.threadTs !== undefined && (typeof incoming.threadTs !== "string" || !/^\d{1,20}\.\d{1,20}$/u.test(incoming.threadTs))) return null;
      return { ...destination, config: { ...saved, ...(incoming.threadTs === undefined ? {} : { threadTs: incoming.threadTs }) } };
    },
    async deliver(input) {
      await authorizeOwner(input.orgId, input.owner);
      const config = input.destination.config as { connection?: unknown; workspace?: unknown; threadTs?: unknown };
      const connection = config.connection;
      const workspace = config.workspace;
      const threadTs = config.threadTs;
      if (typeof workspace === "string") {
        return dependencies.nativeSlack({
          orgId: input.orgId,
          workspace,
          ...(typeof threadTs === "string" ? { threadTs } : {}),
          target: target(input.destination),
          body: input.presentation,
          ...(input.files === undefined || input.files.length === 0 ? {} : { files: input.files }),
          deliveryKey: input.deliveryKey,
          ...(input.identity === undefined ? {} : { identity: input.identity })
        });
      }
      return dependencies.executor({
        orgId: input.orgId,
        owner: input.owner,
        channel: "slack",
        ...(typeof connection === "string" ? { connection } : {}),
        ...(typeof threadTs === "string" ? { threadTs } : {}),
        target: target(input.destination),
        body: input.presentation,
        deliveryKey: input.deliveryKey,
        ...(input.identity === undefined ? {} : { identity: input.identity })
      });
    }
  },
  {
    type: "email",
    version: 1,
    present: ({ automationName, canonicalResult, agentMention }) => automationAgentDeliveryText(automationName, slackMrkdwnToMarkdown(canonicalResult), agentMention),
    replyDestination(destination, conversation) {
      const incoming = conversation.config as { target?: unknown };
      return typeof incoming.target === "string" && target(destination).toLowerCase() === incoming.target.toLowerCase() ? destination : null;
    },
    async deliver(input) {
      await authorizeOwner(input.orgId, input.owner);
      const config = input.destination.config as { connection?: unknown };
      return dependencies.executor({
        orgId: input.orgId,
        owner: input.owner,
        channel: "email",
        ...(typeof config.connection === "string" ? { connection: config.connection } : {}),
        target: target(input.destination),
        subject: input.title ?? "Puffle agent result",
        body: input.presentation,
        deliveryKey: input.deliveryKey,
        ...(input.runId === undefined ? {} : { runId: input.runId })
      });
    }
  },
  {
    type: "webhook",
    version: 1,
    present: ({ automationId, automationName, canonicalResult, destination, consoleOrigin, sessionId }) => webhookPresentation({
      automationId, automationName, canonicalResult, format: String((destination.config as { format?: unknown }).format ?? "json"),
      conversationUrl: consoleOrigin && sessionId ? `${consoleOrigin.replace(/\/$/u, "")}/agents/${encodeURIComponent(automationId)}` : null
    }),
    async deliver(input) {
      await authorizeOwner(input.orgId, input.owner);
      if (!dependencies.webhook) throw new Error("destination_adapter_unavailable");
      return dependencies.webhook({ config: input.destination.config as WebhookAutomationDelivery["config"], body: input.presentation, deliveryKey: input.deliveryKey });
    }
  },
  {
    type: "chat",
    version: 1,
    // The console transcript renders markdown, so reuse the email-style
    // conversion instead of Slack mrkdwn. The agent's name heads the reply so
    // it does not read as Puffle's own answer in the shared transcript.
    present: ({ automationName, canonicalResult }) => `**${automationName}**\n\n${slackMrkdwnToMarkdown(canonicalResult)}`,
    replyDestination() {
      // Chat destinations are synthesized per mention, never resolved from a
      // saved definition destination.
      return null;
    },
    async deliver(input) {
      await authorizeOwner(input.orgId, input.owner);
      const config = input.destination.config as { target?: unknown; request?: unknown };
      const chatSessionId = typeof config.target === "string" ? config.target.trim() : "";
      if (chatSessionId === "") throw new Error("chat delivery target is unavailable");
      const outcome = await withActiveTenant(input.orgId, tenant => withTenant(tenant, () => writeChatAgentReplyTurn({
        orgId: input.orgId,
        environment: consoleEnvironment(),
        chatSessionId,
        turnId: `agent-reply:${input.deliveryKey}`,
        reply: input.presentation,
        ...(input.agentAvatarPath === undefined ? {} : { agentAvatarPath: input.agentAvatarPath })
      })));
      if (outcome === null) throw new Error(`no active tenant named ${input.orgId}`);
      if (outcome === "missing_chat") throw new Error("the invoking chat is unavailable");
      if (outcome === "revoked") return { retryable: true, errorCode: "chat_projection_revoked", errorMessage: "The chat transcript is being rebuilt." };
      return { receipt: `chat:${chatSessionId}:${input.deliveryKey}` };
    }
  }
  ]);
}

export const directAutomationDestinationDeliveryRegistry = createDirectAutomationDestinationDeliveryRegistry();

function deliveryFailureMessage(cause: unknown): string {
  if (!(cause instanceof Error)) return "Destination delivery failed.";
  const message = cause.message.replace(/\s+/gu, " ").trim().slice(0, 500);
  if (!message || /\b(api[ _-]?key|authorization|bearer|password|secret|token)\b/iu.test(message)) {
    return "Destination delivery failed.";
  }
  return message;
}

/**
 * Fans a persisted result out independently. It deliberately has no model
 * dependency: adapters deterministically render the one stored result.
 */
export async function fanoutAutomationDefinitionDeliveries(input: {
  orgId: string;
  owner: AutomationDefinitionOwner;
  automationId: string;
  automationName: string;
  /** The agent's saved colour, so Slack and chat show the same Puffle as the console. */
  avatarTone: AgentAvatarTone;
  avatarShape?: AgentAvatarShape;
  sessionId: string | null;
  canonicalResult: string;
  files?: AutomationDeliveryFile[];
  artifactError?: { code: string; message: string };
  consoleOrigin?: string | null;
  deliveries: AutomationDefinitionDelivery[];
  registry: ReturnType<typeof createAutomationDestinationDeliveryRegistry>;
  dependencies: AutomationDefinitionDeliveryDependencies;
  observe?(input: AutomationTelemetryInput): void;
}): Promise<void> {
  const consoleOrigin = input.consoleOrigin === undefined ? automationConsoleOrigin() : input.consoleOrigin;
  const avatarUrl = automationAgentAvatarUrl(input.avatarTone, consoleOrigin, input.avatarShape);
  const outcomes = await Promise.allSettled(input.deliveries.filter(delivery => delivery.status === "pending").map(async planned => {
    const delivery = await input.dependencies.claim({ orgId: input.orgId, deliveryId: planned.deliveryId });
    if (!delivery) return;
    const claim = delivery.claimToken === undefined ? {} : { claimToken: delivery.claimToken };
    if (input.artifactError) {
      const settled = await input.dependencies.settle({ orgId: input.orgId, deliveryId: delivery.deliveryId, ...claim, status: "failed",
        errorCode: input.artifactError.code, errorMessage: input.artifactError.message });
      if (settled) observeAutomationDelivery(input, delivery, "failed", input.artifactError.code);
      return;
    }
    const adapter = input.registry.resolve(delivery.destination);
    if (!adapter) {
      const settled = await input.dependencies.settle({ orgId: input.orgId, deliveryId: delivery.deliveryId, ...claim, status: "failed", errorCode: "destination_adapter_unavailable", errorMessage: "No delivery adapter is registered for this destination." });
      if (settled) observeAutomationDelivery(input, delivery, "failed", "destination_adapter_unavailable");
      return;
    }
    try {
      const presentation = adapter.present({
        automationId: input.automationId,
        automationName: input.automationName,
        agentMention: automationAgentMention(input.automationName),
        sessionId: input.sessionId,
        canonicalResult: input.canonicalResult,
        consoleOrigin,
        destination: delivery.destination
      });
      const delivered = await adapter.deliver({
        orgId: input.orgId,
        owner: input.owner,
        destination: delivery.destination,
        presentation,
        ...(input.files === undefined || input.files.length === 0 ? {} : { files: input.files }),
        deliveryKey: delivery.deliveryKey,
        title: automationDeliveryTitle(input.automationName, input.canonicalResult),
        runId: delivery.runId,
        ...(delivery.destination.type !== "chat" ? {} : { agentAvatarPath: automationAgentAvatarPath(input.avatarTone, input.avatarShape) }),
        ...(delivery.destination.type !== "slack" ? {} : { identity: {
          name: input.automationName.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 80),
          ...(avatarUrl === null ? {} : { avatarUrl })
        } })
      });
      if (delivered.retryable === true && delivered.errorCode && delivered.errorMessage) {
        // JSON webhooks carry a stable delivery id, but a dead receiver must
        // still release its queue slot and leave a visible terminal outcome.
        if (delivery.destination.type === "webhook" && (delivery.attemptCount ?? 0) >= 3) {
          if (!await input.dependencies.settle({ orgId: input.orgId, deliveryId: delivery.deliveryId, ...claim,
            status: "failed", errorCode: delivered.errorCode,
            errorMessage: `Webhook delivery stopped after ${delivery.attemptCount} attempts. Check the receiver before running the agent again. ${delivered.errorMessage.replace(/; Puffle will try again.*$/u, ".")}` })) {
            throw new Error("agent delivery outcome could not be recorded");
          }
          observeAutomationDelivery(input, delivery, "failed", delivered.errorCode);
          return;
        }
        if (!await input.dependencies.retry({
          orgId: input.orgId,
          deliveryId: delivery.deliveryId,
          ...claim,
          errorCode: delivered.errorCode,
          errorMessage: delivered.errorMessage
        })) {
          throw new Error("agent delivery retry could not be recorded");
        }
        observeAutomationDelivery(input, delivery, "retrying", delivered.errorCode);
        return;
      }
      if (!await input.dependencies.settle({ orgId: input.orgId, deliveryId: delivery.deliveryId, ...claim, status: "delivered", ...(delivered.receipt === undefined ? {} : { receipt: delivered.receipt }) })) {
        throw new Error("agent delivery outcome could not be recorded");
      }
      observeAutomationDelivery(input, delivery, "delivered");
    } catch (cause) {
      const settled = await input.dependencies.settle({
        orgId: input.orgId,
        deliveryId: delivery.deliveryId,
        ...claim,
        status: "failed",
        errorCode: cause instanceof DestinationNeedsOwnerError ? DESTINATION_NEEDS_OWNER : "destination_delivery_failed",
        errorMessage: deliveryFailureMessage(cause)
      });
      if (settled) observeAutomationDelivery(input, delivery, "failed",
        cause instanceof DestinationNeedsOwnerError ? DESTINATION_NEEDS_OWNER : "destination_delivery_failed");
    }
  }));
  const failed = outcomes.find(outcome => outcome.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
}

function observeAutomationDelivery(
  input: Parameters<typeof fanoutAutomationDefinitionDeliveries>[0],
  delivery: AutomationDefinitionDelivery,
  status: "delivered" | "failed" | "retrying",
  errorCode?: string
): void {
  const now = new Date();
  (input.observe ?? captureAutomationTelemetry)({
    event: status === "retrying" ? "automation_delivery_retry_scheduled" : "automation_delivery_finished",
    orgId: input.orgId,
    automationId: input.automationId,
    runId: delivery.runId,
    sessionId: input.sessionId,
    deliveryId: delivery.deliveryId,
    status,
    destinationType: delivery.destination.type,
    destinationVersion: delivery.destination.version,
    errorCode,
    durationMs: delivery.claimedAt ? Math.max(0, now.getTime() - delivery.claimedAt.getTime()) : undefined,
    occurredAt: now
  });
}
