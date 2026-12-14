import { uploadIdentityHeaders, type UploadIdentity } from "./upload-identity";
import type { ApprovalIntent } from "../../../agent/lib/approval-intent";
export type { ApprovalIntent } from "../../../agent/lib/approval-intent";
import type { AgentAvatarShape, AgentAvatarTone, ConsoleChatGoalPauseReason } from "@puffle/memory";
import { browserViewerMetric } from "./browser-viewer-telemetry";
import type { BrowserStartupTiming } from "../../../agent/lib/browser-startup-timing";
import type { EnvVariableScope, EnvVariableView } from "../../../agent/lib/env-variable-contract";
import type { ChatExperienceEvent } from "./chat-experience";
import { computerStartupMetric } from "./computer-startup-performance";
import type { ConsoleView } from "./console-routes";
import { invalidateQueries, peekQuery, prefetchQuery, queryAgeMs, readQuery, type QueryKey, type ReadQueryOptions } from "./query-cache";
import { announceAccountChange } from "./connection-changes";
import { isClaudeSubscriptionAccount, isModelProviderKeyList } from "./model-account-shape";
import { SessionExpiredError, SessionTokenLookupError } from "./session-auth";
import { terminalChatReadAuthError } from "./chat-read-recovery";

export type ConversationStatus = "queued" | "running" | "waiting" | "done" | "failed" | "stopped";
export type ChatListView = "mine" | "all";
export type ChatAccess = Pick<ChatSummary, "canManage" | "canContinue">;
export interface DirectChatBootstrap extends ChatAccess {
  readonly chat: Pick<ChatSummary, "id" | "title" | "status" | "runSequence" | "stopRequested" | "priorSessionIds" | "origin" | "draftKey" | "updatedAt" | "messageCount"> | null;
}

export interface ChatOrigin {
  channel: string;
  label: string | null;
  author?: string | null;
  participants?: string[];
  /** Display names by the provider's user id, for each person who has spoken. */
  senders?: Record<string, string>;
  /** The https origin of the connected app that started it. */
  site?: string | null;
}

/**
 * One turn of the conversation, projected from the eve session's own event
 * stream rather than from a second server-side copy of the transcript.
 */
export interface ChatRun {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  outcome?: "empty-delivery";
  /** Worked time, without time parked on a person, when the run came from stored history. */
  seconds?: number;
}

export interface ChatSummary {
  id: string;
  conversationKey: string;
  title: string | null;
  status: ConversationStatus;
  runSequence: number;
  stopRequested?: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  /** Retired sessions this chat outlived, oldest first, replayed before `id`. */
  priorSessionIds: string[];
  ownerId: string | null;
  origin: ChatOrigin;
  ownerName: string;
  ownerImageUrl: string | null;
  canManage: boolean;
  canContinue: boolean;
  /** Opaque browser draft linked by the runtime on the first request. */
  draftKey?: string;
  /** Archived out of the sidebar's list; only the Archived view lists it. */
  archived?: boolean;
}

export interface ChatDraftResolution {
  readonly draftKey: string;
  readonly state: "pending" | "accepted" | "rejected" | "expired";
  readonly sessionId?: string;
}

export interface Connection {
  name: string;
  description: string;
  command: string;
  toolNames: string[];
  required: boolean;
  hasHealthProbe: boolean;
}

/** One account executor holds for an integration. Never a credential. */
export interface ExternalConnection {
  providerHealth?: {
    reason: "unauthorized" | "forbidden" | "rate_limited" | "rejected";
    authenticationRejected: boolean;
    httpStatus?: number;
    checkedAt: string;
  };
  /** False while native account setup is incomplete. */
  invocationEnabled?: boolean;
  owner: string;
  name: string;
  /** What the service calls this account, when it said. */
  label: string | null;
  /** Whether this connection completed the provider's browser sign-in. */
  oauth?: boolean;
  /** Verified installation identity, including legacy Executor connection names. */
  github?: { installationId: string; repositoryCount: number; managementUrl: string | null };
  /** The member whose own account this is, or null for a shared one. */
  member: string | null;
  /** Caller-specific removal permission computed by the console server. */
  canDisconnect?: boolean;
  /** Whether this personal account is the caller's own, computed by the console server. */
  you?: boolean;
  /** The verified workspace member who added this account, when it was recorded. */
  addedBy?: {
    userId: string;
    name: string;
    imageUrl: string | null;
  } | null;
}

/** One live tool discovered from a connector through Executor. */
export interface ExternalIntegrationTool {
  name: string;
  description: string | null;
  readOnly: boolean | null;
  destructive: boolean | null;
  /** Executor's resolved policy for each visible account, in its saved order. */
  permissions?: { owner: "org" | "user"; connection: string;
    action: "approve" | "require_approval" | "block"; source: "user" | "plugin-default" }[];
}

/** One service this workspace's executor knows about, and what it is connected to. */
export interface ExternalIntegration {
  slug: string;
  label: string | null;
  protocol: string | null;
  /** Executor's non-secret service address, used to choose a logo. */
  displayUrl?: string | null;
  connections: ExternalConnection[];
  /** Older Executor inventory responses may omit tools until refreshed. */
  tools?: ExternalIntegrationTool[];
}

/** One rule over a tool address: allow, require_approval, or block. */
export interface ExternalPolicy {
  /** Executor ordering within one policy owner, when supplied. */
  position?: string;
  id: string;
  pattern: string;
  action: string;
  owner: string;
}

/** What a person may say about one rule, rather than the action's own name. */
export type RuleChoice = "always" | "ask" | "never";
export type ConnectionScope = "personal" | "workspace";

/**
 * What this workspace can reach outside itself, read from its own executor.
 * Executor owns the connections and the keys, so this is a report and never a
 * write, and a workspace without an executor says so rather than showing an
 * empty catalog as though nothing were connected.
 */
export type ExternalInventory =
  | { status: "ready"; integrations: ExternalIntegration[]; policies: ExternalPolicy[]; isolation?: "executor"; approvalMode?: "interactive" }
  | { status: "not_configured" }
  | { status: "failed"; message: string };

export type ExecutorSetupState = { status: "ready" | "setting_up" | "failed" };

/** Safe GitHub App installation facts shown on the Plugins page. */
export interface GitHubConnectionAccount {
  installationId: string;
  owner: "org" | "user";
  member: string | null;
  accountLabel: string | null;
  repositoryCount: number;
  managementUrl: string | null;
  /** The verified workspace member who added this installation. */
  addedBy?: ExternalConnection["addedBy"];
}

export interface GitHubConnectionSummary {
  accounts: GitHubConnectionAccount[];
  repositoryCount: number;
}

/** One tenant-scoped skill plus its generated virtual SKILL.md. */
export type { SkillSetupView } from "../../../agent/lib/skill-setup-contract";

export async function getSkillSetup(name: string): Promise<import("../../../agent/lib/skill-setup-contract").SkillSetupView> {
  const body = await request<{ setup: import("../../../agent/lib/skill-setup-contract").SkillSetupView }>(
    `/api/skills/setup?name=${encodeURIComponent(name)}`, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
  return body.setup;
}

export async function decideSkillProposal(name: string, proposalId: string, decision: "approve" | "reject") {
  return request<{ saved: boolean }>("/api/skills/setup", { method: "POST",
    body: JSON.stringify({ name, proposalId, decision }), signal: AbortSignal.timeout(120_000) });
}

/** Advance one skill's resumable provider-preparation job by a bounded slice.
 * Pass `integration` to prepare one provider (the Skills page's Retry action);
 * omit it to advance whichever providers are next in line. */
export async function prepareSkillProviders(name: string, integration?: string):
  Promise<{ attempted: string[]; providers: Record<string, { status: string; retryable: boolean; attempts: number; definition?: boolean; code?: string; message?: string }>; code?: string }> {
  const body = await request<{ attempted: string[]; providers: Record<string, { status: string; retryable: boolean; attempts: number; definition?: boolean; code?: string; message?: string }>; code?: string }>(
    "/api/skills/prepare", { method: "POST", body: JSON.stringify({ name, ...(integration ? { integration } : {}) }), signal: AbortSignal.timeout(120_000) });
  return body;
}

/** Save the API key a verified skill provider form asks for. The response
 * only says whether the sealed save was accepted; the key never comes back. */
export async function saveSkillCredential(name: string, integration: string, fields: Record<string, string>, permissions?: { formId: string; operations: string[] }): Promise<void> {
  const body = await request<{ ok: boolean; error?: string }>(
    "/api/skills/keys", { method: "POST", body: JSON.stringify({ name, integration, fields, ...permissions }), signal: AbortSignal.timeout(30_000) });
  if (!body.ok) throw new Error(body.error ?? "credential_save_failed");
}

export async function clearSkillCredential(name: string, integration: string): Promise<void> {
  const body = await request<{ ok: boolean; error?: string }>(
    "/api/skills/keys", { method: "DELETE", body: JSON.stringify({ name, integration, fields: {} }), signal: AbortSignal.timeout(30_000) });
  if (!body.ok) throw new Error(body.error ?? "credential_clear_failed");
}

export interface Skill {
  slug: string;
  description: string;
  markdown: string;
  enabled: boolean;

  updatedAt: string;
  revision: number;
  tokens: number;
  deleted?: boolean;
  path: string;
  content: string;
  source?: { kind: "github" | "markdown"; url: string; commit?: string; path: string; sha256: string };
  executable?: boolean;
}

export interface OrgConfigPermissions {
  canManage: boolean;
  readOnlyReason?: string;
}

export interface SkillLimits {
  description: number;
  markdown: number;
}

export interface OrgInstructions extends OrgConfigPermissions {
  markdown: string;
  revision: number;
  tokens: number;
  tokenBudget: number;
  limit: number;
}

export interface DirectAgentAdapter {
  type: string;
  version: number;
  config: unknown;
}
export interface DirectAgentDestination extends DirectAgentAdapter {
  destinationId: string;
}
export interface AgentSharing {
  /** Member ids the owner shared edit access with. */
  editors: string[];
  /** Every member of the organization may edit. */
  orgWide: boolean;
}
/** A change an earlier run sent without a confirmed outcome; later runs will not repeat it until the owner says what happened. */
export interface AgentHeldChange { runId: string; finishedAt: string | null; operation: string; service: string | null; connection: string | null; tool: string | null }
export interface DirectAgentDefinition {
  agentId: string;
  /** Owner only: changes held until the owner checks the provider. */
  heldChanges?: AgentHeldChange[];
  avatarPath?: string;
  /** Live runs take precedence over the most recent finished run. */
  avatarState?: import("./agent-avatar").AgentAvatarState;
  creatorId?: string;
  name: string;
  description?: string;
  legacyName?: string;
  standingInstructions: string;
  trigger: DirectAgentAdapter;
  destinations: DirectAgentDestination[];
  model: string;
  titleGuidance: string;
  memory: string;
  enabled: boolean;
  health?: {
    status: "enabled" | "paused" | "needs_attention";
    message: string | null;
    blockedAt: string | null;
    pendingRuns: number;
    oldestPendingAt: string | null;
    missedScheduleCount: number;
    reviewRuns: number;
    /** The newest finished run; failures here never pause the agent. */
    lastRun?: { runId: string; status: "completed" | "failed"; errorCode: string | null; finishedAt: string } | null;
    /** Failed runs since the last completed one. */
    consecutiveFailures?: number;
    browserSession?: { failureToken: string; origin: string | null; outcomeUnknown: boolean; problemId?: string; reuseUnsupported?: boolean } | null;
    dependencies: { connection: string; tool: string; code: string; automaticCheck: boolean;
      accountConfirmation?: { fingerprint: string; failureToken: string; verificationToken: string | null; canCheckReadAccess: boolean } | null }[];
  };
  sharing?: AgentSharing;
  /** The agent's own conversation, once a run has started one; listed agents carry it. */
  conversationId?: string | null;
  /** When the agent last replied in its conversation; listed agents carry it. */
  lastMessageAt?: string | null;
  /** The start of that reply, still in markdown. */
  lastMessagePreview?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface DirectAgentDefinitionInput {
  agentId?: string;
  enabled?: boolean;
  name: string;
  description?: string;
  standingInstructions: string;
  trigger: DirectAgentAdapter;
  destinations: DirectAgentDestination[];
  model: string;
  titleGuidance: string;
  memory: string;
}
/** The only public agent definition. A definition has one trigger and is enabled when saved. */
export type Agent = DirectAgentDefinition;
export interface AgentRun {
  runId: string; agentId: string; occurrence: unknown;
  status: string; createdAt: string; startedAt: string | null; finishedAt: string | null;
  finalOutput: string | null; error: { code: string | null; message: string | null } | null;
  modelNotice?: string | null;
  /** Set while the run is parked on cards a person must answer. */
  waiting?: { kind: string; prompt: string | null; expiresAt: string | null } | null;
  /** Model work the run did, summed over its model calls. */
  usage?: { modelCalls: number; inputTokens: number; cacheReadTokens: number; outputTokens: number; costUsd?: number; model?: string } | null;
  /** Set when the runtime started this occurrence again, with why. */
  retries?: { count: number; reason: string; message: string | null } | null;
  /** Calls a provider refused before acting (401, 403 or 429); the runtime waited out a rate limit and asked again. */
  providerRefusals?: Array<{ service: string; tool: string; status: number; at: string }>;
  /** Held changes from this run that the owner marked after checking the provider. */
  releasedChanges?: Array<{ service: string | null; tool: string | null; outcome: "not_sent" | "done"; releasedAt: string }>;
  sessionId: string | null;
  deliveries?: Array<{ destinationId: string; type: string; version: number; target: string | null; workspaceName: string | null; channelName: string | null; status: string; receipt: string | null; error: { code: string | null; message: string | null } | null; settledAt: string | null }>;
}
export type AgentRunSummary = Omit<AgentRun, "occurrence" | "finalOutput" | "sessionId">;
export interface AgentRunPage { runs: AgentRunSummary[]; nextCursor: string | null }
export interface WebhookSecret { endpointId: string; publicRouteId: string; generation: number; secret?: string }
export interface WebhookEndpoint { endpointId: string; publicRouteId: string; generation: number; signatureScheme: AutomationWebhookSignatureScheme; signingRequired: boolean }

/** One number a channel reports about itself, in the channel's own terms. */
export interface ChannelStat {
  label: string;
  value: number;
}

/** A Slack workspace this Puffle organization owns. No credential crosses this boundary. */
export interface SlackWorkspace {
  id: string;
  name: string;
  connected: boolean;
  canDisconnect: boolean;
}

export interface SlackChannel {
  id: string;
  name: string;
  private: boolean;
}

/** One transport the agent can be reached on, and whether this deployment has it. */
export interface Channel {
  id: string;
  name: string;
  configured: boolean;
  detail: string;
  /** The environment variables the channel is waiting on, empty once configured. */
  requires: string[];
  /** True when this workspace has the channel even if the setup is unfinished. */
  bound?: boolean;
  /** Slack workspaces connected to this Puffle organization. */
  workspaces?: SlackWorkspace[];
  stats: ChannelStat[];
  /** Where the org connects this channel itself, when the deployment offers it. */
  connect?: { label: string; href: string };
}

/** Plugins owns the built-in transports, rather than leaving them as a separate list. */
export function splitIntegrationChannels(channels: Channel[]): {
  slack: Channel | null;
} {
  let slack: Channel | null = null;
  for (const channel of channels) {
    if (channel.id === "slack") slack ??= channel;
  }
  return { slack };
}

export interface ModelOption {
  /** What choosing it saves, which is the id the router serves. */
  id: string;
  label: string;
  /** The lab that made it, so the picker can show its mark where one belongs. */
  provider: string;
  providerLabel: string;
  /** The lane the picker offers the model as; absent for a linked account. */
  tier?: "high" | "medium" | "low";
  /** Whether this member is charged for it. */
  free: boolean;
  /** How much it reads at once, or null for a linked account. */
  contextWindow: number | null;
  /**
   * This model's fast variant, or null where the lab serves none. The picker
   * offers it as a toggle on this model rather than as a second row.
   */
  fastId: string | null;
  /** MIME types Puffle will accept for this model. */
  attachmentMediaTypes: string[];
  /** Only the personal rows carry this: false means connect first. */
  linked?: boolean;
  /** Which member-owned provider key serves the model; unset for managed rows. */
  byokProvider?: "openai" | "anthropic" | "openrouter";
  /** Staff-only managed model: the picker names it itself instead of a lane. */
  internal?: true;
  /** False for a personal model that takes no reasoning effort. */
  reasoning?: false;
}

export interface ModelInfo {
  executor: string;
  /** The saved model choice, or null when a retired choice must be replaced. */
  model: string | null;
  /** The saved effort for a personal Codex model, or "default" for the model's own. */
  reasoningEffort: string;
  /** The efforts a personal Codex model can be asked for. */
  reasoningEfforts?: string[];
  serviceTier: string;
  /** Whether this deployment has Goal Mode enabled for the selected model. */
  goalModeEnabled: boolean;
  /** The models this deployment will serve, in the order the picker offers them. */
  options: ModelOption[];
  selectionErrorCode?: "selected_model_unavailable";
}

/** Copy and predicate shared by every path that can begin a chat turn. */
export const MODEL_SELECTION_REQUIRED_MESSAGE = "Choose a replacement model before starting a turn.";

export function modelSelectionNeedsReplacement(model: Pick<ModelInfo, "selectionErrorCode"> | null): boolean {
  return model?.selectionErrorCode === "selected_model_unavailable";
}

export type ModelAccountStatus =
  | "unlinked"
  | "pending"
  | "active"
  | "replacing"
  | "reauthentication_required"
  | "rate_limited"
  | "revoking"
  | "disconnected"
  | "cancelled"
  | "timed_out"
  | "temporarily_unavailable"
  | "cleanup_failed"
  | "failed";

export interface ModelAccountLogin {
  loginId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface ModelAccount {
  status: ModelAccountStatus;
  planType: string | null;
  serviceTier: "managed_pattystack" | "linked_codex";
  connectedAt: string | null;
  lastErrorCode: string | null;
  pendingRevocationToken: string | null;
  pendingLoginId: string | null;
  userCode?: string | null;
  verificationUri?: string | null;
  expiresAt?: string | null;
  selectedModel: string | null;
  selectionErrorCode: "selected_model_unavailable" | null;
  modelOptions: Array<{ id: string; label: string }>;
  selectedConnectionPrincipalId: string | null;
  /** Which of that person's Codex accounts is selected. */
  selectedConnectionAccount?: string | null;
  /** The signed-in member's own Codex account this status describes. */
  currentAccount?: string | null;
  pendingAccount?: string | null;
  /** Lightweight state used before the full organization connection list is loaded. */
  selectedConnectionState?: "available" | "rate_limited" | "unavailable" | null;
  connections: ModelAccountConnection[];
}

export interface ModelAccountConnection {
  principalId: string;
  /** Distinguishes one person's several Codex accounts. */
  account: string;
  /** The ChatGPT email the account signed in as, when known. */
  label: string | null;
  name: string;
  you: boolean;
  planType: string | null;
  selected: boolean;
  available: boolean;
  usageAvailable: boolean;
  /** The account needs a new sign-in, which is not the same as a usage limit. */
  reauthenticationRequired?: boolean;
  limits: Array<{ label: string; remainingPercent: number; resetsAt: string | null }>;
}

/**
 * A session computer, as the console is allowed to describe it: `ready`
 * carries a short-lived url to watch its screen on, `asleep` exists but is
 * spun down, `absent` has not been created yet, and `disabled` means this
 * deployment has no computer at all.
 */
export interface Computer {
  /** Links this viewer to the server's metadata-only startup trace. */
  startupTraceId?: string;
  /** Client clock for the request which supplied this viewer. */
  requestStartedAt?: number;
  /** `unavailable` means the VM is running but its desktop viewer cannot be reached. */
  state: "ready" | "asleep" | "absent" | "disabled" | "unavailable";
  name: string | null;
  url: string | null;
  expiresAt: string | null;
  /** Cloud browser: null when unavailable, a null URL while pending, omitted for local Chrome. */
  browser?: {
    url: string | null;
    expiresAt: string | null;
    /** Where the pane drives the live browser directly (screen and input on one ordered channel); absent or null until it is live. */
    controlUrl?: string | null;
    /** An active allocation lost its provider endpoint; request checked owner recovery. */
    recoverable?: boolean;
    generation?: number;
    recovery?: import("../../../agent/lib/browser-cloud-unresponsive").BrowserRecovery;
    /** The provider's recorded session after the browser is gone; marks flag moments the model named. */
    recording?: { url: string; generation: number; marks: { offsetSeconds: number; label: string }[] };
    /** A recording exists but is still processing: keep polling, it is not the ended state. */
    recordingPending?: boolean;
    /** Numeric startup measurements, returned only for opted-in Preview QA. */
    startupTiming?: BrowserStartupTiming;
    /** One current JPEG from launch, shown while the live control channel connects. */
    initialImage?: string;
    /** The server's browser trace for this open, so the pane's events join it in PostHog. */
    traceId?: string;
  } | null;
}

/**
 * One thing that happened on the active session computer: what the action was
 * and when, never the text that was typed.
 */
export interface ComputerEvent {
  id: string;
  kind: "created" | "woke" | "slept" | "action";
  detail: string | null;
  occurredAt: string;
}

/** A computer and its changelog, newest event first. */
export interface ComputerReading {
  computer: Computer;
  login?: SavedBrowserLoginView;
  history: ComputerEvent[];
}

export interface SavedBrowserLoginView {
  /** Saved access is restoring while the owner can already see the browser. */
  restoring?: boolean;
  restoreFailed?: boolean;
  restoreExpired?: boolean;
  revision?: number;
  /** The verified handoff identity, unchanged by later browser operations. */
  resumeRevision?: number;
  modelManaged?: true;
  phase: "available" | "private" | "verifying" | "checking" | "ready" | "not_saved" | "cancelled" | "account_required";
  website: string | null;
  account: string | null;
  message: string;
  cancellationPending?: boolean;
  /** The owner verified this sign-in, but a fresh browser could not reuse it. */
  reuseUnsupported?: boolean;
}

export async function privateBrowserLogin(sessionId: string, action: "start" | "done" | "check" | "cancel" | "restart", input?: { website: string; account: string }): Promise<{ login: SavedBrowserLoginView; saved?: WebsiteLoginSave }> {
  return request(`/api/computer?sessionId=${encodeURIComponent(sessionId)}&login=${action}`, {
    method: "POST", ...(input === undefined ? {} : { body: JSON.stringify(input), headers: { "content-type": "application/json" } })
  });
}

/** One field exactly as the website shows it: its own label, type, placeholder and options. */
export interface PrivateLoginField {
  label: string;
  type: string;
  required: boolean;
  placeholder?: string;
  maxLength?: number;
  minLength?: number;
  pattern?: string;
  min?: string;
  max?: string;
  step?: string;
  autocomplete?: string;
  options?: { value: string; label: string }[];
  /** The option the page's dropdown shows now. */
  selected?: string;
  /** Whether the page's checkbox is ticked now. */
  checked?: boolean;
  /** The page's box already holds a value, such as one entered on an earlier step. */
  filled?: true;
  /** A required dropdown whose empty choice, such as "None", is one the page accepts. */
  emptyAllowed?: true;
  role?: "email" | "password" | "code" | "account" | "identifier" | "captcha";
}
export interface PrivateBrowserLoginForm {
  step: "email" | "email_password" | "password" | "code" | "fields" | "browser" | "waiting";
  accountType?: "email" | "text";
  website: string | null;
  token?: string;
  invalid?: boolean;
  /** The page's own fields, when it labels every one. */
  fields?: PrivateLoginField[];
  /** The text of the page's own submit button. */
  submitLabel?: string;
  /** The website checks no value formats itself, so the card checks none either. */
  noValidate?: true;
  /** The page's captcha image, as a data URL. */
  captchaImage?: string;
  /** The logins saved for this website, by label only: one per list that holds one. */
  savedLogin?: { choices: SavedLoginChoice[] };
}
export interface SavedLoginChoice {
  scope: EnvVariableScope;
  /** What the person reads to tell the login apart, such as "Login for acme.com as d***@gmail.com". */
  note: string;
  savedAt: string;
}
/**
 * How a "Save for future sessions" request stands. It is held until the website
 * confirms the account (`pending`), then saved, so a mistyped password never
 * replaces a login that works. A refusal never undoes the sign-in.
 */
export type WebsiteLoginSave = { ok: true; scope: EnvVariableScope; pending: true } | { ok: true; scope: EnvVariableScope; names: string[] } | { ok: false; error: string };
export interface PrivateBrowserLoginFormReply {
  login: SavedBrowserLoginView;
  form: PrivateBrowserLoginForm;
  /** Present when the person may save to the organization's list. */
  canManageOrganization?: boolean;
  saved?: WebsiteLoginSave;
}
/** `fields` answers a page-described form, one value per field in order. */
/** In `fields`, null keeps the value a box the page already filled holds. */
export interface PrivateLoginCredential { email?: string; password?: string; passcode?: string; fields?: (string | boolean | null)[] }
export async function preparePrivateBrowserLoginForm(sessionId: string): Promise<PrivateBrowserLoginFormReply> {
  return request(`/api/computer?sessionId=${encodeURIComponent(sessionId)}&login=prepare`, { method: "POST" });
}
export async function submitPrivateBrowserLoginForm(
  sessionId: string,
  token: string,
  credential: PrivateLoginCredential,
  /** Also saves the email and password as environment variables for this website. */
  save?: { scope: EnvVariableScope }
): Promise<PrivateBrowserLoginFormReply> {
  // The sensitive container also excludes these values from network diagnostics.
  return request(`/api/computer?sessionId=${encodeURIComponent(sessionId)}&login=submit`, {
    method: "POST", body: JSON.stringify({ token, credential, ...(save === undefined ? {} : { save }) }), headers: { "content-type": "application/json" }
  });
}

/** Fills this website's saved login into its form on the server; the values never reach the browser. */
export async function submitSavedPrivateBrowserLoginForm(sessionId: string, token: string, scope?: EnvVariableScope): Promise<PrivateBrowserLoginFormReply> {
  return request(`/api/computer?sessionId=${encodeURIComponent(sessionId)}&login=submit_saved`, {
    method: "POST", body: JSON.stringify({ token, ...(scope === undefined ? {} : { scope }) }), headers: { "content-type": "application/json" }
  });
}

/** What the model asked the person to type privately. It never carries a value. */
export interface PrivateInputPending {
  id: string;
  label: string;
  kind: "text" | "secret";
  website: string | null;
}
export interface PrivateInputState {
  pending: PrivateInputPending | null;
  ended: { id: string; reason: "expired" | "browser_closed"; website: string | null } | null;
}
export async function getPrivateInput(sessionId: string, signal?: AbortSignal): Promise<PrivateInputState> {
  return request(`/api/private-input?sessionId=${encodeURIComponent(sessionId)}`, signal ? { signal } : {});
}
export async function submitPrivateInput(sessionId: string, requestId: string, value: string): Promise<void> {
  // The sensitive container also excludes the value from network diagnostics.
  await request(`/api/private-input?sessionId=${encodeURIComponent(sessionId)}`, {
    method: "POST", body: JSON.stringify({ requestId, value }), headers: { "content-type": "application/json" }
  });
}

export async function renewPrivateInput(sessionId: string, signal?: AbortSignal): Promise<{ pending: PrivateInputPending | null }> {
  return request(`/api/private-input?sessionId=${encodeURIComponent(sessionId)}`, {
    method: "POST", body: JSON.stringify({ renew: true }), headers: { "content-type": "application/json" }, ...(signal ? { signal } : {})
  });
}

export interface SessionState {
  authenticated: boolean;
  reason: string;
  /** The org this caller's eve state lives under, or null when signed out. */
  orgId: string | null;
}

export interface BillingSummary {
  total: string;
  plan: string;
  topUp: string;
  planExpiresAt: string | null;
}

export interface BillingUsage {
  inference: string;
  compute: string;
  hasRecordedUsage: boolean;
}

export interface BillingCharge {
  id: string;
  resource: "inference" | "compute";
  amount: string;
  fromPlan: string;
  fromTopUp: string;
  settledAt: string;
}

/** Spend since the running plan was paid for, which is the window the page shows. */
export interface BillingSpend {
  since: string | null;
  planAmount: string;
  inference: string;
  compute: string;
  total: string;
  fromPlan: string;
  fromTopUp: string;
  charges: BillingCharge[];
}

export interface BillingPurchaseRecord {
  id: string;
  kind: "plan" | "top_up";
  amount: string;
  status: string;
  createdAt: string;
  confirmedAt: string | null;
}

export interface BillingState {
  freePlan: "eligible" | "claimed" | "unavailable";
  walletHasFunds: boolean;
  planHasFunds: boolean;
  balance: BillingSummary;
  usage: BillingUsage;
  spend: BillingSpend;
  memberUsage: MemberUsageSummary;
  canViewAllMemberUsage: boolean;
  canManage: boolean;
  bypassed: boolean;
  exemption: "organization" | "deployment" | null;
}

export type SetupStepId =
  | "workspace-service"
  | "slack"
  | "first-chat"
  | "automation"
  | (string & {});

export type SetupGroupId = "set-up" | "use" | (string & {});

export type SetupDestination = "connections" | "chats" | "automations" | (string & {});
export type SetupConnectionIntent = "add-connection" | "slack" | "model-account" | (string & {});

export interface SetupStep {
  id: SetupStepId;
  title: string;
  description: string;
  destination: SetupDestination;
  connectionIntent?: SetupConnectionIntent;
  actionLabel: string;
  complete: boolean;
  claimed: boolean;
  reward: { label: string } | null;
  metadataBadge?: string;
}

export interface SetupGroup {
  id: SetupGroupId;
  title: string;
  scopeLabel?: string;
  subtitle?: string;
  completed: number;
  total: number;
  steps: SetupStep[];
}

export interface SetupStatus {
  completed: number;
  total: number;
  canManage?: boolean;
  canClaim: boolean;
  rewardSummary: { claimed: string; total: string } | null;
  groups: SetupGroup[];
}

export type MemberOnboardingStep = "github" | "slack";

export interface MemberOnboardingProgress {
  completedSteps: MemberOnboardingStep[];
}

export interface ProductTourState {
  canManage: boolean;
  dismissed: string[];
}

export interface MemberUsage {
  userId: string;
  name: string;
  inputTokens: string;
  cachedInputTokens: string;
  outputTokens: string;
  totalTokens: string;
  measuredCost: string;
  notBilledTokens: string;
}

export interface MemberUsageSummary {
  members: MemberUsage[];
  total: Omit<MemberUsage, "userId" | "name">;
}

/** This app serves its own API as Next.js route handlers, so every call is same-origin and relative. */
const apiBase = "";

export type ConsoleApiSessionToken = (
  options?: { skipCache?: boolean; organizationId?: string }
) => Promise<string | null>;

/**
 * Preview authorization is deployment-scoped, not active-organization-scoped.
 * Clerk's active organization can change in another tab, so every token asks
 * explicitly for the organization this Preview deployment owns.
 */
export function previewSessionToken(
  provider: ConsoleApiSessionToken,
  expectedOrganizationId = process.env.NEXT_PUBLIC_PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID
): ConsoleApiSessionToken {
  if (typeof expectedOrganizationId !== "string" || expectedOrganizationId.length === 0) return provider;
  return (options = {}) => provider({ ...options, organizationId: expectedOrganizationId });
}

// Each browser tab owns its JavaScript module instance. Keep only Clerk's
// tab-local provider here and resolve a token anew for every request.
let consoleApiSessionToken: ConsoleApiSessionToken | null = null;

export function configureConsoleApiSessionToken(provider: ConsoleApiSessionToken): () => void {
  consoleApiSessionToken = provider;
  return () => {
    if (consoleApiSessionToken === provider) consoleApiSessionToken = null;
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, status: number, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

/**
 * A cached read, named once so the read a page makes and the prefetch made
 * for it describe the same request. See `prefetchConsoleShell`.
 */
export interface ShellRead<T> {
  readonly key: QueryKey;
  readonly load: () => Promise<T>;
  readonly options?: ReadQueryOptions;
}

const shellRead = <T>(key: QueryKey, load: () => Promise<T>, options?: ReadQueryOptions): ShellRead<T> =>
  ({ key, load, options });

const runRead = <T>(read: ShellRead<T>): Promise<T> => readQuery(read.key, read.load, read.options);

const sessionRead = (signal?: AbortSignal) => shellRead<SessionState>(["session"], async () => {
  const body = await request<SessionState>("/api/session", { signal });
  return { authenticated: body.authenticated, reason: body.reason, orgId: body.orgId };
}, { share: signal === undefined });

export async function getSession(signal?: AbortSignal): Promise<SessionState> {
  return runRead(sessionRead(signal));
}

export type MemberUsageRange = "7d" | "30d" | "90d" | "all";

export interface WorkspaceAccessState {
  bypassed: boolean;
  freePlan: "eligible" | "claimed" | "unavailable";
  planExpiresAt: string | null;
}


const setupRead = () => shellRead(["setup"], async () => (await request<{ setup: SetupStatus }>("/api/setup")).setup, {
  persist: true
});

export async function getSetup(): Promise<SetupStatus> {
  return runRead(setupRead());
}

export async function claimSetup(stepId: SetupStepId): Promise<SetupStatus> {
  const res = await request<{ setup: SetupStatus }>("/api/setup/claim", {
    method: "POST",
    body: JSON.stringify({ stepId })
  });
  return res.setup;
}

const onboardingRead = () => shellRead(
  ["onboarding"],
  async () => (await request<{ onboarding: MemberOnboardingProgress }>("/api/onboarding")).onboarding,
  { persist: true }
);

export async function getMemberOnboardingProgress(): Promise<MemberOnboardingProgress> {
  return runRead(onboardingRead());
}

export async function completeMemberOnboardingStep(
  step: MemberOnboardingStep
): Promise<MemberOnboardingProgress> {
  return (await request<{ onboarding: MemberOnboardingProgress }>("/api/onboarding", {
    method: "POST",
    body: JSON.stringify({ step })
  })).onboarding;
}

const tourRead = () => shellRead(["tour"], async () => (await request<{ tour: ProductTourState }>("/api/tour")).tour, {
  persist: true
});

export async function getProductTour(): Promise<ProductTourState> {
  return runRead(tourRead());
}

export async function dismissProductTourHints(hints: readonly string[]): Promise<ProductTourState> {
  return (await request<{ tour: ProductTourState }>("/api/tour", {
    method: "POST",
    body: JSON.stringify({ hints })
  })).tour;
}


/** How many chats one read of the list adds as the person scrolls down. */
export const CHAT_LIST_PAGE_SIZE = 100;

/**
 * The chat list. A `search` term is applied by the server, which is the only
 * side that has the text of chats this browser has not opened. `limit` grows
 * by `CHAT_LIST_PAGE_SIZE` as older chats are scrolled into view.
 */
const chatsRead = (search: string | undefined, view: ChatListView, limit = CHAT_LIST_PAGE_SIZE) => {
  const params = new URLSearchParams();
  if (search !== undefined && search.length > 0) params.set("q", search);
  if (view === "all") params.set("view", "all");
  const firstPage = limit <= CHAT_LIST_PAGE_SIZE;
  if (!firstPage) params.set("limit", String(limit));
  const path = params.size === 0 ? "/api/chats" : `/api/chats?${params.toString()}`;
  // Only the unfiltered first page is worth a reload's first paint; a search
  // is as short-lived as the term typed into it.
  return shellRead(
    firstPage ? ["chats", view, search ?? ""] : ["chats", view, search ?? "", limit],
    async () => (await request<{ chats: ChatSummary[] }>(path)).chats,
    { persist: firstPage && (search === undefined || search.length === 0) }
  );
};

export async function listChats(search?: string, view: ChatListView = "mine", limit = CHAT_LIST_PAGE_SIZE): Promise<ChatSummary[]> {
  return runRead(chatsRead(search, view, limit));
}

export const archivedChatsKey = (view: ChatListView, search = "", limit = CHAT_LIST_PAGE_SIZE): QueryKey => ["chats", "archived", view, search, limit];

/** The chats archived out of the sidebar's list, newest activity first, a page at a time like Recents. */
export async function listArchivedChats(view: ChatListView = "mine", search = "", limit = CHAT_LIST_PAGE_SIZE): Promise<ChatSummary[]> {
  const params = new URLSearchParams({ archived: "1" });
  if (view === "all") params.set("view", "all");
  if (search.trim() !== "") params.set("q", search.trim());
  if (limit > CHAT_LIST_PAGE_SIZE) params.set("limit", String(limit));
  return runRead(shellRead(archivedChatsKey(view, search.trim(), limit), async () => (await request<{ chats: ChatSummary[] }>(`/api/chats?${params.toString()}`)).chats, { fresh: true }));
}

/** Registers a reload-safe server receipt before dispatching a new chat. */
export async function registerChatDraft(draftKey: string): Promise<void> {
  await request("/api/chats/drafts", {
    body: JSON.stringify({ draftKey }),
    keepalive: true,
    method: "POST"
  });
}

/** Best-effort metrics use the same tab-scoped authentication as chat requests. */
export async function reportChatExperience(sessionId: string, events: readonly ChatExperienceEvent[]): Promise<{ accepted: number }> {
  return request(`/api/chats/${encodeURIComponent(sessionId)}/experience`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ events }),
    keepalive: true
  }, false, false, false);
}

/** Stores a new-chat Goal Mode request before Eve receives its idempotent kickoff. */
export async function prepareChatGoalDraft(
  draftKey: string,
  input: { objective: string; successCriteria: string }
): Promise<void> {
  await request("/api/chats/drafts/goal", {
    method: "POST",
    body: JSON.stringify({ draftKey, ...input })
  });
}

/** Reads the server-owned outcomes for locally persisted new-chat drafts. */
export async function getChatDraftResolutions(draftKeys: readonly string[]): Promise<ChatDraftResolution[]> {
  if (draftKeys.length === 0) return [];
  const params = new URLSearchParams();
  for (const draftKey of draftKeys) params.append("draftKey", draftKey);
  const body = await request<{ drafts: ChatDraftResolution[] }>(`/api/chats/drafts?${params.toString()}`);
  return body.drafts;
}

/** Tells the server a registered draft was definitively rejected locally. */
export async function rejectChatDraft(draftKey: string): Promise<void> {
  await request("/api/chats/drafts", {
    body: JSON.stringify({ draftKey }),
    keepalive: true,
    method: "DELETE"
  });
}

// A caller with its own signal neither joins another's request nor is joined
// by one: its abort must reach only its own read.
const chatBootstrapRead = (sessionId: string, signal?: AbortSignal) => shellRead<DirectChatBootstrap>(["chat", sessionId], async () => {
  const body = await request<{
    access: ChatAccess;
    chat: DirectChatBootstrap["chat"];
  }>(`/api/chats/${encodeURIComponent(sessionId)}`, { signal });
  return { ...body.access, chat: body.chat };
}, { persist: true, share: signal === undefined });

export async function getChatBootstrap(sessionId: string, signal?: AbortSignal): Promise<DirectChatBootstrap> {
  return runRead(chatBootstrapRead(sessionId, signal));
}


export type ChatAgentInvocation =
  | { readonly kind: "queued"; readonly runId: string; readonly automationId: string; readonly agentName: string }
  | { readonly kind: "unmatched" }
  | { readonly kind: "ambiguous" };

export interface ChatAgentTask {
  runId: string;
  automationId: string;
  agentName: string;
  requestTurnId: string;
  originSessionId: string;
  state: "working" | "needs_person" | "completed" | "failed";
  result: string | null;
  permission: { sessionId: string; callId: string; requestId: string; intent: ApprovalIntent } | null;
}

export async function getChatAgentTasks(sessionId: string): Promise<ChatAgentTask[]> {
  const body = await request<{ tasks: ChatAgentTask[] }>(`/api/chats/${encodeURIComponent(sessionId)}/agent-invocations`);
  if (!Array.isArray(body.tasks)) throw new Error("Agent task status is unavailable.");
  return body.tasks;
}

export interface PendingChatAgentRun {
  readonly runId: string;
  readonly automationId: string;
  readonly agentName: string;
}

export async function getPendingChatAgentRuns(sessionId: string): Promise<readonly PendingChatAgentRun[]> {
  const body = await request<{ runs?: readonly PendingChatAgentRun[] }>(`/api/chats/${encodeURIComponent(sessionId)}/agent-invocations`);
  return body.runs ?? [];
}

export async function getChatAgentInvocation(sessionId: string, clientMessageId: string): Promise<PendingChatAgentRun | null> {
  const body = await request<{ invocation: PendingChatAgentRun | null }>(`/api/chats/${encodeURIComponent(sessionId)}/agent-invocations?clientMessageId=${encodeURIComponent(clientMessageId)}`,
    { signal: AbortSignal.timeout(8_000) }, false, false);
  return body.invocation ?? null;
}

/**
 * Routes a message carrying an `@agent` mention to the matching agent. The
 * agent's answer lands inside this chat's transcript when the run finishes.
 * "unmatched" means no agent owns that handle and the caller should send the
 * text as an ordinary message instead.
 */
export async function invokeChatAgent(sessionId: string, input: {
  clientMessageId: string;
  message: string;
}): Promise<ChatAgentInvocation> {
  try {
    const body = await request<unknown>(`/api/chats/${encodeURIComponent(sessionId)}/agent-invocations`, {
      method: "POST",
      body: JSON.stringify(input)
    }, false, false);
    const queued = body as { ok?: unknown; runId?: unknown; automationId?: unknown; agentName?: unknown };
    if (queued.ok === true && typeof queued.runId === "string" && typeof queued.automationId === "string") {
      return { kind: "queued", runId: queued.runId, automationId: queued.automationId,
        agentName: typeof queued.agentName === "string" && queued.agentName.length > 0 ? queued.agentName : "Agent" };
    }
    return { kind: "unmatched" };
  } catch (cause) {
    if (cause instanceof ApiError) {
      const error = typeof cause.details === "object" && cause.details !== null
        ? (cause.details as { error?: unknown }).error : undefined;
      if (cause.status === 404 && error === "no_matching_agent") return { kind: "unmatched" };
      if (cause.status === 409 && error === "ambiguous_agent") return { kind: "ambiguous" };
    }
    throw cause;
  }
}

/** A change an agent proposed from an `@` mention, waiting for the person to apply it. */
export interface AgentEditProposal {
  proposalId: string;
  automationId: string;
  agentName: string | null;
  summary: string;
  changes: Record<string, unknown>;
  before: Record<string, unknown>;
  createdAt: string;
  canApply?: boolean;
  approvalRequested?: boolean;
}

export async function getAgentEditProposals(sessionId: string): Promise<AgentEditProposal[]> {
  const body = await request<{ proposals: AgentEditProposal[] }>(`/api/chats/${encodeURIComponent(sessionId)}/agent-edits`);
  return Array.isArray(body.proposals) ? body.proposals : [];
}

export async function decideAgentEditProposal(
  sessionId: string,
  proposalId: string,
  decision: "apply" | "dismiss" | "request_approval"
): Promise<{ status: "applied" | "dismissed" | "approval_requested"; automationId?: string; message?: string; confirmationRecorded?: boolean }> {
  return request(`/api/chats/${encodeURIComponent(sessionId)}/agent-edits/${encodeURIComponent(proposalId)}`, {
    method: "POST",
    body: JSON.stringify({ decision })
  }, false, false);
}

export async function confirmAgentEditMessage(sessionId: string, message: string, clientMessageId: string): Promise<{
  handled: boolean; message?: string; confirmationRecorded?: boolean; status?: string;
}> {
  return request(`/api/chats/${encodeURIComponent(sessionId)}/agent-edits`, {
    method: "POST", body: JSON.stringify({ message, clientMessageId })
  }, false, false);
}

/** Reads the durable lineage when a continuation response may have been lost. */
export async function isChatContinuationRecorded(from: string, to: string): Promise<boolean> {
  try {
    const target = await getChatBootstrap(to);
    return target.chat?.priorSessionIds.includes(from) ?? false;
  } catch (cause) {
    // The replacement may never have acquired an owner or a chat row. A
    // committed continuation has both, because /continue verifies its target.
    if (cause instanceof ApiError && cause.status === 404) return false;
    throw cause;
  }
}

/** The safe goal projection returned by the Goal Mode console API. */
export interface ChatGoal {
  goalId: string;
  sessionId: string;
  sessionGeneration: number;
  objective: string;
  successCriteria: string;
  lifecycleStatus: "active" | "paused" | "completed" | "stopped";
  pauseReason: ConsoleChatGoalPauseReason | null;
  blockedEvidence: string | null;
  completionEvidence: string | null;
  lastEvaluationReason?: string | null;
  acceptedCount: number;
  turnLimit: number;
  stateVersion: number;
  canControl: boolean;
  canPause: boolean;
  canContinue: boolean;
  canStop: boolean;
  activeTurnId: string | null;
  requestId: string | null;
}

export type ChatGoalAction = "pause" | "continue" | "stop";

/** Reads a claimed chat's current Goal Mode state, or null when it has none. */
export async function getChatGoal(sessionId: string, signal?: AbortSignal): Promise<ChatGoal | null> {
  return (await request<{ goal: ChatGoal | null }>(`/api/chats/${encodeURIComponent(sessionId)}/goal`, { signal })).goal;
}

/** Starts Goal Mode for the authenticated owner's claimed chat. */
export async function startChatGoal(
  sessionId: string,
  input: { objective: string; successCriteria: string }
): Promise<ChatGoal> {
  return (
    await request<{ goal: ChatGoal }>(`/api/chats/${encodeURIComponent(sessionId)}/goal`, {
      method: "POST",
      body: JSON.stringify(input)
    })
  ).goal;
}

/** Applies one owner-controlled, state-version-fenced Goal Mode transition. */
export async function updateChatGoal(
  sessionId: string,
  action: ChatGoalAction,
  expectedStateVersion: number
): Promise<ChatGoal> {
  return (
    await request<{ goal: ChatGoal }>(`/api/chats/${encodeURIComponent(sessionId)}/goal`, {
      method: "PATCH",
      body: JSON.stringify({ action, expectedStateVersion })
    })
  ).goal;
}

/**
 * Records the eve session a chat runs on, with the title and preview the sidebar
 * shows and `content`, the chat's message text flattened for search.
 */
export async function saveChat(
  sessionId: string,
  title: string | null,
  preview: string | null,
  content: string | null = null
): Promise<void> {
  await request(`/api/chats/${sessionId}`, { method: "POST", body: JSON.stringify({ title, preview, content }) });
}

/** Creates an owned conversation without starting an ordinary model turn. */
export async function prepareAgentMentionChat(draftKey: string, workspaceKey: string): Promise<string> {
  if (typeof workspaceKey !== "string" || workspaceKey.length === 0) throw new Error("This workspace could not be confirmed.");
  if (!/^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(draftKey)) {
    throw new Error("This chat draft could not be opened safely.");
  }
  const result = await request<{ sessionId?: unknown }>("/eve/v1/session", {
    method: "POST", redirect: "error", headers: { "x-puffle-draft-key": draftKey },
    // This is only an idempotency namespace; the runtime verifies the org
    // independently from the authenticated request.
    body: JSON.stringify({ operationId: `agent-mention:${workspaceKey}:${draftKey}` })
  });
  if (typeof result.sessionId !== "string" || !/^[a-zA-Z0-9_:-]{1,128}$/.test(result.sessionId)) {
    throw new Error("The agent's chat could not be confirmed. Your message is saved.");
  }
  return result.sessionId;
}

/** Renames a chat to what its reader called it; the summariser then leaves it alone. */
export async function renameChat(sessionId: string, title: string): Promise<void> {
  await request(`/api/chats/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    body: JSON.stringify({ rename: title })
  });
}

/** Who the caller's own chat is shared with. A chat is private until its owner shares it. */
export interface ChatSharing {
  members: string[];
  orgWide: boolean;
  /** Anyone with the link can read it, signed in or not. */
  public: boolean;
  /** The chat read its owner's private content, so it can never be shared. */
  privateContent: boolean;
}

export const chatSharingKey = (sessionId: string): QueryKey => ["chat-sharing", sessionId];

const chatSharingRead = (sessionId: string) => shellRead(
  chatSharingKey(sessionId),
  async () => (await request<{ sharing: ChatSharing }>(`/api/chats/${encodeURIComponent(sessionId)}/sharing`)).sharing
);

export async function getChatSharing(sessionId: string): Promise<ChatSharing> {
  return runRead(chatSharingRead(sessionId));
}

/** Starts reading who a chat is shared with as its menu opens, so the Share dialog finds the answer waiting. */
export function prefetchChatSharing(sessionId: string): void {
  prefetchUnlessFresh(chatSharingRead(sessionId));
}

/** How many people a chat can be shared with by name; the sharing route refuses more. */
export const CHAT_SHARE_MEMBER_LIMIT = 200;

export async function shareChat(sessionId: string, sharing: { members: string[]; orgWide: boolean; public: boolean }): Promise<ChatSharing> {
  return (await request<{ sharing: ChatSharing }>(`/api/chats/${encodeURIComponent(sessionId)}/sharing`, {
    method: "PUT",
    body: JSON.stringify(sharing)
  })).sharing;
}

export interface SiteSharing {
  members: string[];
  orgWide: boolean;
}

export async function getSiteSharing(siteId: string): Promise<SiteSharing> {
  return (await request<{ sharing: SiteSharing }>(`/api/sites/${encodeURIComponent(siteId)}/sharing`)).sharing;
}

export async function shareSite(siteId: string, sharing: SiteSharing): Promise<SiteSharing> {
  return (await request<{ sharing: SiteSharing }>(`/api/sites/${encodeURIComponent(siteId)}/sharing`, {
    method: "PUT",
    body: JSON.stringify(sharing)
  })).sharing;
}

/** Archives a chat out of the sidebar's list, or brings it back. */
export async function archiveChat(sessionId: string, archived: boolean): Promise<void> {
  await request(`/api/chats/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    body: JSON.stringify({ archive: archived })
  });
}

/** Takes a chat out of the sidebar's index. The eve session behind it is not touched. */
export async function deleteChat(sessionId: string): Promise<void> {
  await request(`/api/chats/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
}

export type DriveKind = "personal" | "shared" | "organization";
export type DriveRole = "owner" | "editor" | "viewer";

/** One drive plus the signed-in member's own access to it. */
export interface Drive {
  id: string;
  kind: DriveKind;
  name: string;
  ownerMemberId: string | null;
  role: DriveRole;
  fileCount: number;
  /** What its files add up to, against the ten gigabytes a drive holds. */
  bytes: number;
  bytesLimit: number;
  createdAt: string;
  updatedAt: string;
}

export interface DriveFile {
  name: string;
  size: number;
  contentType: string;
  uploadedBy: string;
  updatedAt: string;
}

export interface DriveMember {
  memberId: string;
  role: Exclude<DriveRole, "owner">;
  grantedBy: string;
  createdAt: string;
}

/**
 * The drives this member can reach. The server takes who is asking from the
 * clerk session, so there is no member to pass here and no way to ask about
 * somebody else's.
 */
const drivesRead = () => shellRead(["drives"], async () => (await request<{ drives: Drive[] }>("/api/drives")).drives, { persist: true });

export async function listDrives(): Promise<Drive[]> {
  return runRead(drivesRead());
}

export async function createDrive(name: string): Promise<Drive> {
  return (await request<{ drive: Drive }>("/api/drives", { method: "POST", body: JSON.stringify({ name }) })).drive;
}

export async function renameDrive(driveId: string, name: string): Promise<Drive> {
  const body = await request<{ drive: Drive }>(`/api/drives/${encodeURIComponent(driveId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name })
  });
  return body.drive;
}

/** Closes a drive and forgets its files. Only its owner can. */
export async function deleteDrive(driveId: string): Promise<void> {
  await request(`/api/drives/${encodeURIComponent(driveId)}`, { method: "DELETE" });
}

export async function listDriveFiles(driveId: string): Promise<DriveFile[]> {
  return (await request<{ files: DriveFile[] }>(`/api/drives/${encodeURIComponent(driveId)}/files`)).files;
}

/** One file plus the signed url where it can be downloaded for fifteen minutes. */
export async function driveFileDownload(driveId: string, name: string): Promise<{ file: DriveFile; url: string }> {
  return await request<{ file: DriveFile; url: string }>(
    `/api/drives/${encodeURIComponent(driveId)}/files?name=${encodeURIComponent(name)}`
  );
}

/** Where one file can be downloaded from, signed for a quarter of an hour. */
export async function driveFileLink(driveId: string, name: string): Promise<string> {
  return (await driveFileDownload(driveId, name)).url;
}

/**
 * Uploads one file. The bytes go from this browser straight to the bucket
 * through a url the server signed for that one object, so a ten gigabyte file
 * never passes through the console, and `onProgress` is what the browser saw of
 * that transfer rather than a guess.
 */
export async function uploadDriveFile(
  driveId: string,
  file: File,
  options: { name?: string; onProgress?: (fraction: number) => void; signal?: AbortSignal; expectedIdentity?: UploadIdentity; isCurrentScope?: () => boolean } = {}
): Promise<DriveFile> {
  const assertCurrent = () => {
    if (options.signal?.aborted || options.isCurrentScope?.() === false) throw new Error("Your account or workspace changed. Select the file again.");
  };
  const identity = { headers: uploadIdentityHeaders(options.expectedIdentity), signal: options.signal };
  assertCurrent();
  const name = options.name ?? file.name;
  const contentType = file.type === "" ? "application/octet-stream" : file.type;
  const started = await request<{ upload: { name: string; url: string; contentType: string } }>(
    `/api/drives/${encodeURIComponent(driveId)}/uploads`,
    { ...identity, method: "POST", body: JSON.stringify({ name, size: file.size, contentType }) }
  );
  assertCurrent();
  await putBytes(started.upload.url, file, started.upload.contentType, options);
  assertCurrent();
  const done = await request<{ file: DriveFile }>(`/api/drives/${encodeURIComponent(driveId)}/uploads`, {
    ...identity,
    method: "PUT",
    body: JSON.stringify({ name: started.upload.name })
  });
  assertCurrent();
  return done.file;
}

/**
 * XMLHttpRequest rather than fetch, for the one thing fetch still cannot do:
 * tell the page how far an upload has got.
 */
async function putBytes(
  url: string,
  file: File,
  contentType: string,
  options: { onProgress?: (fraction: number) => void; signal?: AbortSignal }
): Promise<void> {
  if (options.signal?.aborted) throw new Error("The upload was stopped.");
  await new Promise<void>((resolve, reject) => {
    const sending = new XMLHttpRequest();
    sending.open("PUT", url);
    sending.setRequestHeader("content-type", contentType);
    sending.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable && options.onProgress !== undefined) {
        options.onProgress(event.total === 0 ? 1 : event.loaded / event.total);
      }
    });
    sending.addEventListener("load", () => {
      if (sending.status >= 200 && sending.status < 300) resolve();
      else reject(new Error(`The upload was refused (${sending.status}).`));
    });
    sending.addEventListener("error", () => reject(new Error("The upload could not be sent.")));
    sending.addEventListener("abort", () => reject(new Error("The upload was stopped.")));
    options.signal?.addEventListener("abort", () => sending.abort());
    sending.send(file);
  });
}

export async function deleteDriveFile(driveId: string, name: string, options: { expectedIdentity?: UploadIdentity; signal?: AbortSignal } = {}): Promise<void> {
  await request(`/api/drives/${encodeURIComponent(driveId)}/files?name=${encodeURIComponent(name)}`, {
    method: "DELETE", headers: uploadIdentityHeaders(options.expectedIdentity), signal: options.signal
  });
}

export async function listDriveMembers(driveId: string): Promise<DriveMember[]> {
  return (await request<{ members: DriveMember[] }>(`/api/drives/${encodeURIComponent(driveId)}/members`)).members;
}

export async function shareDrive(
  driveId: string,
  memberId: string,
  role: Exclude<DriveRole, "owner">
): Promise<DriveMember> {
  const body = await request<{ member: DriveMember }>(`/api/drives/${encodeURIComponent(driveId)}/members`, {
    method: "POST",
    body: JSON.stringify({ memberId, role })
  });
  return body.member;
}

export async function unshareDrive(driveId: string, memberId: string): Promise<void> {
  await request(`/api/drives/${encodeURIComponent(driveId)}/members?memberId=${encodeURIComponent(memberId)}`, {
    method: "DELETE"
  });
}

/**
 * Points a chat whose session died at the fresh session that continues it, so
 * the sidebar keeps one entry and a reload replays the whole conversation.
 * Linking is idempotent on the server, and a fetch that dies in flight leaves
 * the lineage unwritten for good, so a transient failure earns another send.
 * `keepalive` lets the request finish even while the page is reloading.
 */
export async function continueChat(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const result = await request<{ ok?: boolean; continued?: boolean }>(
        `/api/chats/${encodeURIComponent(from)}/continue`,
        { method: "POST", keepalive: true, body: JSON.stringify({ to }) },
        attempt > 0
      );
      if (result.ok === true && result.continued === true) return;
    } catch (cause) {
      if (attempt === 3 || (cause instanceof ApiError && cause.status >= 400 && cause.status < 500
        && cause.status !== 409 && cause.status !== 429)) throw cause;
    }
    await sleep(150 * (attempt + 1));
  }
  throw new Error("The chat could not be linked. Try again.");
}

/**
 * Tells the model call running on this chat to abort now. Eve's cancel is sent
 * separately and settles the turn; this is what makes Stop take effect at once.
 */
export async function stopChatRun(sessionId: string, sequence: number | undefined): Promise<"accepted" | "no_active_turn"> {
  // The turn's durable sequence keeps a slow request from stopping the turn sent
  // after it. Without one, the server stops whatever is running.
  const { status } = await request<{ status: "accepted" | "no_active_turn" }>(
    `/api/chats/${encodeURIComponent(sessionId)}/stop`,
    { method: "POST", body: JSON.stringify(sequence === undefined ? {} : { sequence }) }
  );
  return status;
}

/**
 * Indexes the text of a chat this browser just replayed, without saying anything
 * happened in it: opening a chat is reading, so it leaves the sidebar in the
 * order it was already in.
 */
export async function indexChatText(sessionId: string, content: string, expectedSequence: number): Promise<void> {
  // Reading changes nothing the sidebar paints, so the cached list stays.
  await request(`/api/chats/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    body: JSON.stringify({ content, indexOnly: true, expectedSequence })
  }, false, true, false);
}

/**
 * Whether the stored terminal turn at this sequence ended while required
 * input was still open, read from the chat log. The stored payload is the
 * artifact-exact record; the event tail a status probe read can miss a card the
 * turn asked early and left unanswered. The answer is tri-state: a turn the log
 * does not hold yet reports `undefined`, inconclusive, rather than letting a
 * missing entry pass for proof that nothing is pending.
 */
export async function chatTurnAwaitingInput(sessionId: string, turnSequence: number): Promise<boolean | undefined> {
  interface LogEntry {
    entryKey: string;
    kind?: string;
    sourceSessionId?: string | null;
    turnSequence?: number | null;
    payload?: { artifacts?: AwaitedArtifact[] };
  }
  try {
    const path = `/api/chats/${encodeURIComponent(sessionId)}/log`;
    const open = await request<{ skeleton?: LogEntry[]; entries?: LogEntry[] }>(path);
    const position = open.skeleton?.find((entry) => entry.kind === "turn"
      && entry.sourceSessionId === sessionId && entry.turnSequence === turnSequence);
    if (position === undefined) return undefined;
    const loaded = open.entries?.find((entry) => entry.entryKey === position.entryKey);
    const body = loaded ?? (await request<{ entries?: LogEntry[] }>(`${path}/entries`, {
      method: "POST",
      body: JSON.stringify({ keys: [position.entryKey] })
    }, false, true, false)).entries?.find((entry) => entry.entryKey === position.entryKey);
    return body === undefined ? undefined : turnLeftInputOpen(body.payload);
  } catch {
    return undefined;
  }
}

type AwaitedArtifact = { kind?: string; status?: string; output?: { status?: string } };

function turnLeftInputOpen(payload: { artifacts?: AwaitedArtifact[] } | undefined): boolean {
  const artifacts = Array.isArray(payload?.artifacts) ? payload.artifacts : [];
  return artifacts.some((artifact) =>
    (
      artifact?.kind === "approval"
      && artifact?.status !== "resolved" && artifact?.status !== "approved"
      && artifact?.status !== "rejected" && artifact?.status !== "answered"
    )
    || (
      artifact?.kind === "tool"
      && (artifact.output?.status === "sign_in"
        || artifact.output?.status === "needs_oauth_app"
        || artifact.output?.status === "needs_key")
    )
  );
}

/** Repairs a derived sidebar status from the durable Eve stream. */
export async function settleChatStatus(
  sessionId: string,
  status: "done" | "failed" | "waiting",
  observedSequence: number,
  expectedSequence: number
): Promise<boolean> {
  const body = await request<{ updated: boolean }>(`/api/chats/${encodeURIComponent(sessionId)}`, {
    method: "PATCH",
    body: JSON.stringify({ status, observedSequence, expectedSequence })
  });
  return body.updated;
}

/** What a reader thought of one answer. */
export type AnswerRating = "up" | "down";

/** The ratings this chat already carries, by the id of the answer each is about. */
export async function listAnswerRatings(sessionId: string): Promise<Record<string, AnswerRating>> {
  const body = await request<{ ratings: Record<string, AnswerRating> }>(
    `/api/chats/${encodeURIComponent(sessionId)}/ratings`
  );
  return body.ratings;
}

/** Rates one answer, or withdraws the rating when `rating` is null. */
export async function rateAnswer(
  sessionId: string,
  messageId: string,
  rating: AnswerRating | null
): Promise<Record<string, AnswerRating>> {
  const body = await request<{ ratings: Record<string, AnswerRating> }>(
    `/api/chats/${encodeURIComponent(sessionId)}/ratings`,
    { method: "POST", body: JSON.stringify({ messageId, rating }) }
  );
  return body.ratings;
}

export interface Referral { path: string; pending: number; reserved: number; rewarded: number; limit: number }

/** The workspace's referral link and counts, held so reopening the dialog paints them while they are read again. */
export async function getReferral(): Promise<Referral> {
  return readQuery(["referral"], async () => (await request<{ referral: Referral }>("/api/referrals", { method: "POST" })).referral);
}

/**
 * A `/feedback` note, on its way to the people who build Puffle. The chat is
 * named so they can open the conversation the note is about; a draft chat that
 * has not started yet has none to name.
 */
export async function sendFeedback(note: string, sessionId?: string): Promise<void> {
  await request("/api/feedback", {
    method: "POST",
    body: JSON.stringify(sessionId === undefined ? { note } : { note, sessionId })
  });
}

export type ConnectionsResponse = {
  connections: Connection[];
  external: ExternalInventory;
  github: GitHubConnectionSummary | null;
  canManage: boolean;
  /** Connector slugs whose chat setup card is dead for the requested session. */
  dead: string[];
};

const connectionsQueryKey = (session?: string): QueryKey => session === undefined ? ["connections"] : ["connections", "session", session];

export function peekConnections(session?: string): ConnectionsResponse | undefined {
  const cached = peekQuery<ConnectionsResponse>(connectionsQueryKey(session));
  return cached?.external.status === "ready" ? cached : undefined;
}

export async function listConnections(options: { fresh?: boolean; session?: string; timeoutMs?: number } = {}): Promise<ConnectionsResponse> {
  // A completed sign-in must not join a read started before the callback saved
  // the account. Session keys also keep one chat's cancelled cards out of another.
  return readQuery(connectionsQueryKey(options.session), async () => {
    const result = await loadConnections(options);
    if (options.session !== undefined && result.external.status !== "ready") throw new Error("Connections unavailable");
    return result;
  }, { persist: true, fresh: options.fresh === true });
}

const connectionsRead = () => shellRead(["connections"], () => loadConnections(), { persist: true });

function loadConnections(options: { session?: string; timeoutMs?: number } = {}): Promise<ConnectionsResponse> {
  return request<ConnectionsResponse>("/api/connections", {
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    headers: options.session === undefined ? undefined : { "x-puffle-session": options.session }
  }).then((body) => ({
    connections: body.connections,
    external: body.external,
    github: body.github,
    canManage: body.canManage,
    dead: Array.isArray(body.dead) ? body.dead : []
  }));
}

/** A held answer younger than this is shown as it is, without reading again early. */
const PREFETCH_FRESH_MS = 30_000;

/** Starts a read early unless the held answer is fresh, so passing over a link does not repeat it. */
function prefetchUnlessFresh(read: ShellRead<unknown>): void {
  const age = queryAgeMs(read.key);
  if (age !== undefined && age < PREFETCH_FRESH_MS) return;
  void prefetchQuery(read.key, read.load, read.options);
}

/** Starts the workspace's connections read early, for a list about to show them, unless the held one is fresh. */
export function prefetchConnections(): void {
  prefetchUnlessFresh(connectionsRead());
}

/** Lightweight readiness used while a new workspace executor boots. */
export async function getExecutorSetupState(): Promise<ExecutorSetupState> {
  const body = await request<{ setup: ExecutorSetupState }>("/api/connections?setup=executor", {
    signal: AbortSignal.timeout(8_000)
  });
  return body.setup;
}

/** Loads one selected connector's live tools without expanding the whole inventory response. */
export async function listPluginTools(integration: string): Promise<ExternalIntegrationTool[]> {
  return readQuery(["connections", "tools", integration], async () => {
    const body = await request<{ tools: ExternalIntegrationTool[] }>(
      `/api/connections?integration=${encodeURIComponent(integration)}`
    );
    return Array.isArray(body.tools) ? body.tools : [];
  }, { persist: true });
}

/** One thing Puffle's own form asks for when a service wants a key. */
export interface KeyField {
  name: string;
  label: string;
  secret?: boolean;
  options?: { value: string; label: string }[];
  defaultValue?: string;
}

export interface ConnectionKeyAttempt {
  status: "pending" | "saving" | "connected" | "uncertain" | "expired";
  integration: string;
  displayName: string;
  displayUrl?: string | null;
  account: string | null;
  invocationEnabled?: boolean;
  canShare: boolean;
  /** The first submitted choice is fixed so every retry addresses the same account. */
  scope: ConnectionScope | null;
}

/** Reads whether one secure chat card is still usable after a reload. */
export async function connectionKeyAttempt(attempt: string): Promise<ConnectionKeyAttempt> {
  const body = await request<{ attempt: ConnectionKeyAttempt }>(
    `/api/connections/key?attempt=${encodeURIComponent(attempt)}`,
    { cache: "no-store" }
  );
  return body.attempt;
}

/** How connecting one service went, in the words the page shows. */
export type ConnectStart =
  | { status: "connected"; account: string | null }
  | { status: "sign_in"; url: string; connectionState?: string }
  | { status: "needs_key"; fields: KeyField[] }
  | { status: "needs_oauth_app"; fields: KeyField[] }
  | { status: "unsupported" };

/**
 * Starts connecting one service: either the provider's own page, or the fields
 * Puffle's own form asks for.
 *
 * The browser goes to the service, signs in, and comes back here. Nothing about
 * where the connection is kept crosses this call.
 */
export async function connectPlugin(
  integration: string,
  scope: ConnectionScope,
  connection?: string
): Promise<{ connect: ConnectStart; external?: ExternalInventory }> {
  const body = await request<{ connect: ConnectStart; external?: ExternalInventory }>("/api/connections", {
    method: "POST",
    body: JSON.stringify({ integration, scope, ...(connection === undefined ? {} : { connection }) })
  });
  return { connect: body.connect, external: body.external };
}

/**
 * Sends the key a person typed to Puffle's own server, which connects the service
 * with it. The value goes one way: what comes back is the account the service
 * says it is, and the plugins after the write.
 */
export async function savePluginKey(
  integration: string,
  values: Record<string, string>,
  scope: ConnectionScope,
  attempt?: string,
  connection?: string
): Promise<{ account: string | null; verification?: "authentication_verified" | "unverified"; external: ExternalInventory }> {
  const body = await request<{ connect: { account: string | null; verification?: "authentication_verified" | "unverified" }; external: ExternalInventory }>(
    "/api/connections/key",
    {
      method: "POST",
      body: JSON.stringify({
        integration,
        values,
        scope,
        ...(attempt === undefined ? {} : { attempt }),
        ...(connection === undefined ? {} : { connection })
      })
    }
  );
  // A key connects or reconnects an account wherever it is typed, so the
  // accounts Plugins holds are stale until it reads them again. Plugins' own
  // key form commits the returned inventory right after, which clears this.
  announceAccountChange();
  return {
    account: body.connect.account,
    ...(body.connect.verification === undefined ? {} : { verification: body.connect.verification }),
    external: body.external
  };
}

/** An internal account id such as `member3f90...` names nothing a person knows. */
function readableAccount(account: string | null): string | null {
  return account === null || /^[a-z_-]*[0-9a-f]{24,}$/iu.test(account) ? null : account;
}

/** What a chat card adds under "Connected": nothing, unless the key is unchecked or the account has a name. */
export function savedKeyDetail(name: string, account: string | null, verification?: "authentication_verified" | "unverified"): string | null {
  return verification === "unverified" || readableAccount(account) !== null ? savedKeyNote(name, account, verification) : null;
}

/** Plain words for what a saved key proved. Unverified keys are stored, and
 * the first real request is what checks them. */
export function savedKeyNote(name: string, account: string | null, verification?: "authentication_verified" | "unverified"): string {
  account = readableAccount(account);
  if (verification === "unverified") {
    return `${name} key saved${account === null ? "" : ` as ${account}`}. Puffle will confirm it works the first time it uses ${name}.`;
  }
  return account === null ? `${name} is connected.` : `${name} is connected as ${account}.`;
}

/** Save a provider OAuth app, then start its sign-in without returning the secret. */
export async function savePluginOAuthApp(
  integration: string,
  credentials: { clientId: string; clientSecret: string },
  scope: ConnectionScope,
  connection?: string
): Promise<{ connect: Extract<ConnectStart, { status: "sign_in" | "connected" }>; external?: ExternalInventory }> {
  return request("/api/connections/oauth-app", {
    method: "POST",
    body: JSON.stringify({ integration, ...credentials, scope, ...(connection === undefined ? {} : { connection }) })
  });
}

/** Remove one account and return Executor's fresh workspace inventory. */
export async function removePluginConnection(
  integration: string,
  name: string,
  owner?: "org" | "user"
): Promise<ExternalInventory> {
  const body = await request<{ external: ExternalInventory }>("/api/connections", {
    method: "DELETE",
    body: JSON.stringify({ integration, name, owner })
  });
  return body.external;
}

export async function pendingApproval(sessionId: string, callId: string): Promise<ApprovalIntent | null> {
  const body = await request<{ intent: ApprovalIntent | null }>(
    `/api/approvals?session=${encodeURIComponent(sessionId)}&call=${encodeURIComponent(callId)}`
  );
  return body.intent;
}

/** Turns the call this conversation is waiting on into a standing yes. */
export async function alwaysAllowPending(sessionId: string, callId: string): Promise<void> {
  await request<{ ok: true }>("/api/approvals", {
    method: "POST",
    body: JSON.stringify({ session: sessionId, call: callId })
  });
}

export async function renewApprovalCard(sessionId: string, callId: string, approve = false): Promise<{ status: "renewed" }> {
  return request<{ status: "renewed" }>("/api/approvals", {
    method: "PATCH",
    body: JSON.stringify({ session: sessionId, call: callId, ...(approve ? { approve: true } : {}) })
  }, false, false);
}

/**
 * Gives the answer to the cards an agent's run waits on, so the run continues as
 * the agent. `handled: false` means the chat is not waiting on such a card and
 * the browser answers it the ordinary way.
 */
export async function answerAgentRunInput(
  sessionId: string, responses: readonly { requestId: string; optionId?: string; text?: string }[]
): Promise<{ handled: boolean }> {
  return request<{ handled: boolean }>(`/api/chats/${encodeURIComponent(sessionId)}/input-responses`, {
    method: "POST",
    body: JSON.stringify({ responses })
  }, false, false);
}

export async function answerApprovalCard(
  sessionId: string, callId: string, requestId: string, decision: "approve" | "decline"
): Promise<{ status: "answered" }> {
  return request<{ status: "answered" }>("/api/approvals", {
    method: "POST",
    body: JSON.stringify({ session: sessionId, call: callId, requestId, decision })
  }, false, false);
}

/** Changes one rule and answers with the rules as executor holds them after it. */
export async function savePluginRule(
  integration: string,
  tool: string,
  scope: ConnectionScope,
  choice: RuleChoice
): Promise<{ external: ExternalInventory; tools: NonNullable<ExternalIntegration["tools"]> }> {
  return request<{ external: ExternalInventory; tools: NonNullable<ExternalIntegration["tools"]> }>("/api/connections", {
    method: "PUT",
    body: JSON.stringify({ integration, tool, scope, choice })
  });
}

const skillsRead = () => shellRead<{ skills: Skill[]; limits: SkillLimits } & OrgConfigPermissions>(["skills"], async () => {
  const body = await request<{ skills: Skill[]; limits: SkillLimits } & OrgConfigPermissions>("/api/skills");
  return {
    skills: body.skills,
    limits: body.limits,
    canManage: body.canManage,
    readOnlyReason: body.readOnlyReason
  };
}, { persist: true });

export async function listSkills(): Promise<{ skills: Skill[]; limits: SkillLimits } & OrgConfigPermissions> {
  return runRead(skillsRead());
}

/**
 * Creates or replaces a skill by slug, and returns the org's skills after the
 * write. A skill the console saves is a live one, so `enabled` is left to the
 * route, which reads an absent flag as enabled.
 */
export async function saveSkill(
  skill: Pick<Skill, "slug" | "description" | "markdown"> & { enabled?: boolean },
  expectedRevision?: number
): Promise<Skill[]> {
  const body: Record<string, unknown> = { ...skill };
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  return (await request<{ skills: Skill[] }>("/api/skills", { method: "PUT", body: JSON.stringify(body) })).skills;
}

export async function deleteSkill(slug: string, expectedRevision?: number): Promise<Skill[]> {
  const params = new URLSearchParams({ slug });
  if (expectedRevision !== undefined) params.set("expectedRevision", String(expectedRevision));
  return (
    await request<{ skills: Skill[] }>(`/api/skills?${params.toString()}`, { method: "DELETE" })
  ).skills;
}

export async function setSkillEnabled(slug: string, enabled: boolean, expectedRevision: number): Promise<Skill[]> {
  return (await request<{ skills: Skill[] }>("/api/skills", { method: "POST",
    body: JSON.stringify({ action: "set_enabled", slug, enabled, expectedRevision }) })).skills;
}

/** The instructions this org appends to the shared prompt. */
const instructionsRead = () => shellRead<OrgInstructions>(["instructions"], async () => {
  const body = await request<
    { markdown: string; revision: number; tokens: number; tokenBudget: number; limit: number } & OrgConfigPermissions
  >("/api/instructions");
  return {
    markdown: body.markdown,
    revision: body.revision,
    tokens: body.tokens,
    tokenBudget: body.tokenBudget,
    limit: body.limit,
    canManage: body.canManage,
    readOnlyReason: body.readOnlyReason
  };
}, { persist: true });

export async function getInstructions(): Promise<OrgInstructions> {
  return runRead(instructionsRead());
}

export async function saveInstructions(markdown: string, expectedRevision?: number): Promise<OrgInstructions> {
  const body: Record<string, unknown> = { markdown };
  if (expectedRevision !== undefined) body.expectedRevision = expectedRevision;
  const response = await request<
    { ok: true; markdown: string; revision: number; tokens: number; tokenBudget: number; limit: number } & OrgConfigPermissions
  >("/api/instructions", { method: "PUT", body: JSON.stringify(body) });
  return {
    markdown: response.markdown,
    revision: response.revision,
    tokens: response.tokens,
    tokenBudget: response.tokenBudget,
    limit: response.limit,
    canManage: response.canManage,
    readOnlyReason: response.readOnlyReason
  };
}

const channelsRead = () => shellRead(["channels"], async () => (await request<{ channels: Channel[] }>("/api/channels")).channels, {
  persist: true
});

export type { EnvVariableScope, EnvVariableView };

export interface EnvVariables extends OrgConfigPermissions {
  organization: EnvVariableView[];
  personal: EnvVariableView[];
}

export interface EnvVariableCreate {
  scope: EnvVariableScope;
  name: string;
  value: string;
  /** The one host Puffle may send the value to; blank stores it unused. */
  allowedHost?: string;
  /** Whether commands on Puffle's computer get it. */
  onComputer?: boolean;
}

// Held in memory only, so a revisit paints the list it saw; never persisted.
const envVariablesRead = () => shellRead<EnvVariables>(["env-variables"], async () => {
  const body = await request<EnvVariables>("/api/env-variables");
  return {
    organization: body.organization,
    personal: body.personal,
    canManage: body.canManage,
    readOnlyReason: body.readOnlyReason
  };
});

/** The organization's variables and the caller's own: names and hosts, never values. */
export async function getEnvVariables(): Promise<EnvVariables> {
  return runRead(envVariablesRead());
}

/** Saves every variable or none of them. */
export async function createEnvVariables(variables: readonly EnvVariableCreate[]): Promise<void> {
  await request("/api/env-variables", { method: "POST", body: JSON.stringify({ variables }) });
}

/** A `value` replaces the stored one; leaving it out keeps it. */
export async function updateEnvVariable(
  id: string,
  change: { name?: string; value?: string; allowedHost?: string; onComputer?: boolean }
): Promise<void> {
  await request(`/api/env-variables/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(change) });
}

export interface SecretRequestStatus {
  status: "pending" | "saved" | "expired";
  fields: string[];
  scope: EnvVariableScope | null;
  canManage: boolean;
}

/** A secret Puffle asked this person for in chat: names and status only. */
export async function getSecretRequest(id: string): Promise<SecretRequestStatus> {
  return request<SecretRequestStatus>(`/api/env-variables/requests/${encodeURIComponent(id)}`);
}

/** Answers it: the values go straight into the environment variables and are never returned. */
export async function answerSecretRequest(
  id: string,
  answer: { scope: EnvVariableScope; allowedHost: string; values: Record<string, string> }
): Promise<{ names: string[]; scope: EnvVariableScope }> {
  return request(`/api/env-variables/requests/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(answer) });
}

export async function deleteEnvVariable(id: string): Promise<void> {
  await request(`/api/env-variables/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export async function listChannels(): Promise<Channel[]> {
  return runRead(channelsRead());
}

export async function listSlackChannels(workspaceId: string): Promise<SlackChannel[]> {
  return (await request<{ channels: SlackChannel[] }>(
    `/api/slack/channels?workspace=${encodeURIComponent(workspaceId)}`,
    { signal: AbortSignal.timeout(15_000) },
  )).channels;
}

/** Disconnect one Slack workspace, then best-effort read its fresh channel state. */
export async function disconnectSlackWorkspace(workspaceId: string): Promise<Channel | null> {
  await request<{ ok: true }>("/api/slack/workspaces", {
    method: "DELETE",
    body: JSON.stringify({ workspaceId })
  });
  return listChannels()
    .then((channels) => channels.find((channel) => channel.id === "slack") ?? null)
    .catch(() => null);
}

const modelRead = () => shellRead(["model"], async () => (await request<{ model: ModelInfo }>("/api/model")).model, {
  persist: true
});

/** The model one agent runs on, or a new agent's default. Cached under `model`, so a model write refreshes it. */
export function getAgentModel(agentId: string): Promise<ModelInfo | null> {
  const query = agentId === "new" ? "scope=agent" : `scope=agent&agentId=${encodeURIComponent(agentId)}`;
  return readQuery(["model", "agent", agentId], async () => (await request<{ model?: ModelInfo }>(`/api/model?${query}`)).model ?? null, { persist: true });
}

export async function getModel(): Promise<ModelInfo> {
  return runRead(modelRead());
}

/** Saves the model this member wants their turns to run on. */
export async function chooseModel(model: string): Promise<ModelInfo> {
  return (
    await request<{ model: ModelInfo }>("/api/model", { method: "POST", body: JSON.stringify({ model }) })
  ).model;
}

/** Saves how hard this member's personal Codex model thinks; "default" clears it. */
export async function chooseReasoningEffort(reasoningEffort: string): Promise<ModelInfo> {
  return (
    await request<{ model: ModelInfo }>("/api/model", { method: "POST", body: JSON.stringify({ reasoningEffort }) })
  ).model;
}

const modelAccountRead = (includeConnections: boolean) => shellRead(["model-account", includeConnections], async () => {
  const path = includeConnections ? "/api/model-account?connections=1" : "/api/model-account";
  return (await modelAccountRequest<{ account: ModelAccount }>(path)).account;
}, { persist: true });

export async function getModelAccount(includeConnections = false): Promise<ModelAccount> {
  return runRead(modelAccountRead(includeConnections));
}

/** With `addAccount`, signs in another Codex account beside the ones already connected. */
export async function connectModelAccount(addAccount = false): Promise<ModelAccountLogin> {
  return (await modelAccountRequest<{ login: ModelAccountLogin }>("/api/model-account/connect", {
    method: "POST", ...(addAccount ? { body: JSON.stringify({ addAccount: true }) } : {})
  })).login;
}

export async function reconnectModelAccount(account?: string): Promise<ModelAccountLogin> {
  return (await modelAccountRequest<{ login: ModelAccountLogin }>("/api/model-account/reconnect", {
    method: "POST", ...(account === undefined ? {} : { body: JSON.stringify({ account }) })
  })).login;
}

export async function cancelModelAccountConnect(): Promise<ModelAccount> {
  return (await modelAccountRequest<{ account: ModelAccount }>("/api/model-account/cancel", { method: "POST" })).account;
}

export async function disconnectModelAccount(account?: string): Promise<void> {
  await modelAccountRequest(account === undefined ? "/api/model-account" : `/api/model-account?account=${encodeURIComponent(account)}`, { method: "DELETE" });
}

export async function switchToManagedModelAccount(): Promise<ModelAccount> {
  return (await modelAccountRequest<{ account: ModelAccount }>("/api/model-account/switch-managed", { method: "POST" })).account;
}

export async function choosePersonalCodexModel(model: string): Promise<ModelAccount> {
  return (
    await modelAccountRequest<{ account: ModelAccount }>("/api/model-account/model", {
      method: "POST",
      body: JSON.stringify({ model })
    })
  ).account;
}

/** What the console may know about a stored provider key: never the key. */
export interface ModelProviderKey {
  provider: "openai" | "anthropic" | "openrouter";
  configured: boolean;
  status: ModelAccountStatus;
  connectedAt: string | null;
  lastErrorCode: string | null;
}

export async function listModelProviderKeys(): Promise<ModelProviderKey[]> {
  return runRead(shellRead(["model-keys"], async () => {
    const { keys } = await modelAccountRequest<{ keys: unknown }>("/api/model-keys");
    if (!isModelProviderKeyList(keys)) throw new Error("Model keys unavailable");
    return keys;
  }, { persist: true }));
}

export async function saveModelProviderKey(provider: "openai" | "anthropic" | "openrouter", apiKey: string): Promise<ModelProviderKey> {
  return (await modelAccountRequest<{ key: ModelProviderKey }>("/api/model-keys", {
    method: "POST",
    body: JSON.stringify({ provider, apiKey })
  })).key;
}

export async function removeModelProviderKey(provider: "openai" | "anthropic" | "openrouter"): Promise<ModelProviderKey> {
  return (await modelAccountRequest<{ key: ModelProviderKey }>("/api/model-keys", {
    method: "DELETE",
    body: JSON.stringify({ provider })
  })).key;
}

export async function useModelAccountConnection(principalId: string, account?: string): Promise<ModelAccount> {
  return (
    await modelAccountRequest<{ account: ModelAccount }>("/api/model-account/use", {
      method: "POST",
      body: JSON.stringify(account === undefined ? { principalId } : { principalId, account })
    })
  ).account;
}

const MODEL_ACCOUNT_REQUEST_TIMEOUT_MS = 15_000;

/** Model-account actions must always release their disabled UI state. */
export function modelAccountRequest<T = unknown>(
  path: string,
  init: RequestInit = {},
  timeoutMs = MODEL_ACCOUNT_REQUEST_TIMEOUT_MS
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
    timeoutMs
  );
  const signal = init.signal == null
    ? controller.signal
    : AbortSignal.any([init.signal, controller.signal]);
  return request<T>(path, { ...init, signal }).finally(() => clearTimeout(timer));
}

const agentsRead = () => shellRead(["agents"], async () => (await request<{ agents: Agent[] }>("/api/agents")).agents, {
  persist: true
});

export async function listAgents(options: { fresh?: boolean } = {}): Promise<Agent[]> {
  if (options.fresh) return (await request<{ agents: Agent[] }>("/api/agents")).agents;
  return runRead(agentsRead());
}
export async function saveAgentDefinition(input: DirectAgentDefinitionInput): Promise<DirectAgentDefinition> {
  return (await request<{ agent: DirectAgentDefinition }>("/api/agents", { method: "POST", body: JSON.stringify(input) })).agent;
}
export async function getAgentDetails(id: string): Promise<{ agent: Agent; canRun: boolean }> {
  return request(`/api/agents/${encodeURIComponent(id)}`);
}
export async function getAgent(id: string): Promise<Agent> { return (await getAgentDetails(id)).agent; }
export async function recoverAgentBrowser(id: string, failureToken: string, action: "open" | "confirm", signal: AbortSignal, confirmedOrigin?: string): Promise<{ agent?: Agent; privateSignInRequired?: boolean; origin?: string; computerUrl?: string; originConfirmationRequired?: string }> {
  return request(`/api/agents/${encodeURIComponent(id)}/recovery`, { method: "POST", signal,
    body: JSON.stringify({ failureToken, ...(action === "open" ? { openBrowser: true } : { confirmBrowserAccount: true, ...(confirmedOrigin === undefined ? {} : { confirmedOrigin }) }) }) });
}

export async function continueAgentBrowserTask(id: string, failureToken: string, requestId: string, signal: AbortSignal): Promise<{ runId: string; continuationRunId: string }> {
  return request(`/api/agents/${encodeURIComponent(id)}/recovery`, { method: "POST", signal,
    body: JSON.stringify({ continueBrowserTask: true, failureToken, requestId }) });
}

export async function findAgentBrowserTask(id: string, failureToken: string, requestId: string, signal: AbortSignal): Promise<{ attempt: { runId: string; continuationRunId: string } | null }> {
  return request(`/api/agents/${encodeURIComponent(id)}/recovery?${new URLSearchParams({ failureToken, requestId })}`, { signal });
}

export async function releaseAgentHeldChange(id: string, change: Pick<AgentHeldChange, "runId" | "operation">, outcome: "not_sent" | "done"): Promise<Agent> {
  return (await request<{ agent: Agent }>(`/api/agents/${encodeURIComponent(id)}/recovery`, { method: "POST",
    body: JSON.stringify({ releaseHeldChange: true, runId: change.runId, operation: change.operation, outcome }) })).agent;
}

export async function deleteAgent(id: string): Promise<void> {
  await request<{ ok: boolean }>(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
}
/** Replaces who beyond the owner may edit an agent. Owner only. */
export async function shareAgent(id: string, sharing: AgentSharing): Promise<Agent> {
  return (await request<{ agent: Agent }>(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(sharing) })).agent;
}
/** Turns an agent on or off without touching any other saved setting. */
export type AgentAvatarChange = { avatarTone?: AgentAvatarTone; avatarShape?: AgentAvatarShape };
/** Changes only an agent's colour, character, or both. */
export async function setAgentAvatar(id: string, change: AgentAvatarChange): Promise<Agent> {
  return (await request<{ agent: Agent }>(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(change) })).agent;
}

export async function setAgentEnabled(id: string, enabled: boolean): Promise<Agent> {
  return (await request<{ agent: Agent }>(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ enabled }) })).agent;
}
/** Renames an agent without touching any other saved setting. */
export async function renameAgent(id: string, name: string): Promise<Agent> {
  return (await request<{ agent: Agent }>(`/api/agents/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) })).agent;
}
export async function getWebhookEndpoint(id: string): Promise<WebhookEndpoint | null> {
  return (await request<{ webhook: WebhookEndpoint | null }>(`/api/agents/${encodeURIComponent(id)}/webhook`)).webhook;
}
/** Requires (with the sender's secret) or stops requiring signed deliveries; the secret is never returned. */
export type WebhookSignatureSender = "puffle-hmac" | "standard-webhooks" | "github" | "stripe" | "linear";
export async function setWebhookSigning(id: string, input: { signingRequired: true; secret: string; scheme?: WebhookSignatureSender } | { signingRequired: false }): Promise<void> {
  await request(`/api/agents/${encodeURIComponent(id)}/webhook`, { method: "POST", body: JSON.stringify(input) });
}
export async function runAgentNow(id: string, requestId: string): Promise<AgentRun> {
  const result = await request<{ run: AgentRun }>(`/api/agents/${encodeURIComponent(id)}/runs`, {
    method: "POST", body: JSON.stringify({ requestId })
  });
  return result.run;
}

export async function listAgentRuns(id: string, cursor?: string): Promise<AgentRunPage> {
  const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
  return request<AgentRunPage>(`/api/agents/${encodeURIComponent(id)}/runs${query}`);
}
export async function getAgentRun(id: string, runId: string): Promise<AgentRun> {
  return readQuery(
    ["agents", "run", id, runId],
    async () => (await request<{ run: AgentRun }>(`/api/agents/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`)).run,
    { retain: false }
  );
}

/** Reads without waking. A Browser-only read omits the cloud browser's unused VM and changelog. */
export async function getComputer(sessionId: string, signal?: AbortSignal, driving = false, screen?: "browser"): Promise<ComputerReading> {
  const started = performance.now();
  const requestStartedAt = Date.now();
  const reading = await request<ComputerReading>(`/api/computer?sessionId=${encodeURIComponent(sessionId)}${driving ? "&driving=1" : ""}${screen === "browser" ? "&screen=browser" : ""}`, { signal });
  if (screen !== "browser") {
    reading.computer.requestStartedAt = requestStartedAt;
    computerStartupMetric(sessionId, reading.computer.startupTraceId, "request", started,
      { method: "GET", request_started_at_ms: requestStartedAt });
  }
  return reading;
}

/**
 * Which of the shared browser's page targets belong to this chat. The pane
 * shows only those, so another chat's page never appears in it.
 */
export async function getComputerTabs(sessionId: string, targetIds: readonly string[], signal?: AbortSignal, popupCandidates: readonly string[] = []): Promise<{ scoped: boolean; owned: string[]; preferredTarget?: string }> {
  const hints = popupCandidates.length === 0 ? "" : `&popupTabs=${encodeURIComponent(popupCandidates.join(","))}`;
  const answer = await request<{ scoped: boolean; owned: string[]; preferredTarget?: string }>(
    `/api/computer?sessionId=${encodeURIComponent(sessionId)}&tabs=${encodeURIComponent(targetIds.join(","))}${hints}`, { signal });
  return { scoped: answer.scoped === true, owned: Array.isArray(answer.owned) ? answer.owned : [],
    ...(typeof answer.preferredTarget === "string" ? { preferredTarget: answer.preferredTarget } : {}) };
}

/**
 * Wakes one chat's computer, starts its desktop, and returns a url to watch it on.
 * With `show`, the wake also puts chrome in front, or clears the desktop.
 */
export async function wakeComputer(sessionId: string, options?: { show?: "browser" | "desktop"; recoverLostBrowser?: boolean; restart?: "check" | "page" | "browser"; signal?: AbortSignal }): Promise<ComputerReading> {
  /* After the pane lost its line, the server checks the browser answers and replaces it if not. */
  const screen = (options?.show === undefined ? "" : `&screen=${options.show}`)
    + (options?.show === "browser" && options.recoverLostBrowser === true ? `&recover=${options.restart ?? "lost"}` : "");
  const measure = options?.show === "browser" && typeof window !== "undefined" && new URLSearchParams(window.location.search).get("browserTiming") === "1";
  const startedAt = performance.now();
  const requestStartedAt = Date.now();
  let reading: ComputerReading;
  try {
    reading = await request<ComputerReading>(`/api/computer?sessionId=${encodeURIComponent(sessionId)}${screen}${measure ? "&browserTiming=1" : ""}`, { method: "POST", signal: options?.signal });
  } catch (cause) {
    if (options?.show === "browser") browserViewerMetric(sessionId, "request_failed", startedAt, {
      error: cause instanceof Error ? cause.name : "request failed",
      ...(typeof (cause as { status?: unknown })?.status === "number" ? { http_status: (cause as { status: number }).status } : {})
    });
    throw cause;
  }
  if (options?.show === "browser") {
    const traceId = reading.computer.browser?.traceId;
    browserViewerMetric(sessionId, "request", startedAt, traceId === undefined ? {} : { browser_trace_id: traceId });
  }
  if (options?.show !== "browser") {
    reading.computer.requestStartedAt = requestStartedAt;
    computerStartupMetric(sessionId, reading.computer.startupTraceId, "request", startedAt,
      { method: "POST", request_started_at_ms: requestStartedAt });
  }
  const timing = reading.computer.browser?.startupTiming;
  if (timing !== undefined) {
    timing.receivedAt = performance.now();
    timing.requestMs = timing.receivedAt - startedAt;
  }
  return reading;
}

/** One file of a memory package as the tree lists it. */
export interface MemoryTreeEntry {
  path: string;
  description: string | null;
  type: string | null;
  plugin?: string;
  revision: number;
  updatedAt: string;
  warnings: string[];
}

export type MemoryPackageGroup = "org" | "user" | "connection" | "agent";

export interface MemoryPackageTree {
  /** The path prefix without its trailing slash, such as `users/user_123`. */
  label: string;
  group: MemoryPackageGroup;
  /** What the sidebar calls the package: the person's name, the service, the automation. */
  title: string;
  /** A user package belonging to the signed-in person. */
  you: boolean;
  writable: boolean;
  entries: MemoryTreeEntry[];
}

export interface MemoryRevisionSummary {
  revision: number;
  reason: string;
  actor: string;
  writtenAt: string;
}

export interface MemoryFile {
  path: string;
  content: string;
  description: string | null;
  type: string | null;
  revision: number;
  updatedAt: string;
  revisions: MemoryRevisionSummary[];
}

export interface MemorySearchLine {
  path: string;
  line: number;
  text: string;
}

export type OrgMemberRole = "org:admin" | "org:member";

export interface OrgMember {
  userId: string;
  name: string;
  email: string | null;
  role: OrgMemberRole;
  roleLabel: string;
  imageUrl: string | null;
  joinedAt: string;
  you: boolean;
}

export interface OrgInvitation {
  id: string;
  email: string;
  role: OrgMemberRole;
  roleLabel: string;
  invitedAt: string;
}

export interface OrgDirectory {
  name: string;
  /** The uploaded logo, or null while the org has none. */
  imageUrl: string | null;
  canManage: boolean;
  members: OrgMember[];
  invitations: OrgInvitation[];
}

/** `fresh` also skips the server's own copy of the directory, which another process may hold. */
const organizationRead = (fresh = false) => shellRead(
  ["organization"],
  async () => {
    const skipServerCache = takeServerFresh("organization") || fresh;
    const init = skipServerCache ? { headers: { [SERVER_FRESH_HEADER]: "1" } } : {};
    return (await request<{ organization: OrgDirectory }>("/api/organization", init)).organization;
  },
  { persist: true }
);

/** Who is in the org and who has been invited. Nobody's work is included. */
export async function getOrganization(options: { fresh?: boolean } = {}): Promise<OrgDirectory> {
  const read = organizationRead(options.fresh === true);
  return readQuery(read.key, read.load, { ...read.options, ...options });
}

/** Renames the org. Admin only. Answers with the org as it now stands. */
export async function renameOrganization(name: string): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>("/api/organization", {
    method: "PATCH",
    body: JSON.stringify({ name })
  });
  return body.organization;
}

/** Deletes the signed-in person's own account; `confirmation` is the typed phrase. */
export async function deleteAccount(confirmation: string): Promise<void> {
  await request("/api/account", { method: "DELETE", body: JSON.stringify({ confirmation }) });
}

/** Deletes the org. Admin only; `confirmation` is the typed `delete <org name>`. */
export async function deleteOrganization(confirmation: string): Promise<void> {
  await request("/api/organization", { method: "DELETE", body: JSON.stringify({ confirmation }) });
}

/** Who a new chat is readable by: its owner only, or the whole workspace. */
export type ChatDefaultVisibility = "private" | "workspace";

export async function getChatDefaultVisibility(): Promise<ChatDefaultVisibility> {
  return (await request<{ visibility: ChatDefaultVisibility }>("/api/organization/chat-visibility")).visibility;
}

/** Changes the default for chats started from now on. Admin only. */
export async function setChatDefaultVisibility(visibility: ChatDefaultVisibility): Promise<ChatDefaultVisibility> {
  const body = await request<{ visibility: ChatDefaultVisibility }>("/api/organization/chat-visibility", {
    method: "PUT",
    body: JSON.stringify({ visibility })
  });
  return body.visibility;
}

export type ExperimentName = "sites";
export interface WorkspaceExperiments {
  experiments: Record<ExperimentName, boolean>;
  canManage: boolean;
}

/** Which experimental features this workspace has on, and whether the caller may change them. */
export async function getWorkspaceExperiments(): Promise<WorkspaceExperiments> {
  const body = await request<WorkspaceExperiments>("/api/organization/experiments");
  return { experiments: body.experiments, canManage: body.canManage };
}

/** Turns one experimental feature on or off for the workspace. Admin only. */
export async function setWorkspaceExperiment(experiment: ExperimentName, enabled: boolean): Promise<WorkspaceExperiments> {
  const body = await request<WorkspaceExperiments>("/api/organization/experiments", {
    method: "PUT",
    body: JSON.stringify({ experiment, enabled })
  });
  return { experiments: body.experiments, canManage: body.canManage };
}

export type WhatsAppLinkAttempt = "none" | "waiting_for_scan" | "failed" | "expired";
export type WhatsAppLinkState =
  | { linked: true; healthy: boolean; number: string | null; attempt: WhatsAppLinkAttempt }
  | { linked: false; attempt: WhatsAppLinkAttempt };
/** The caller's own WhatsApp link. `configured` is false on a server without Unipile settings. */
export type WhatsAppSummary =
  | { configured: false }
  | { configured: true; whatsapp: WhatsAppLinkState; /** Unipile could not be reached just now. */ unavailable?: boolean };

export async function getWhatsApp(): Promise<WhatsAppSummary> {
  const body = await request<WhatsAppSummary & { ok: true }>("/api/whatsapp");
  if (!body.configured) return { configured: false };
  return { configured: true, whatsapp: body.whatsapp, ...(body.unavailable ? { unavailable: true } : {}) };
}

/** A fresh QR or pairing-code page for linking the caller's WhatsApp, or `null` when it is already linked and working. */
export async function startWhatsAppLink(): Promise<string | null> {
  const body = await request<{ status: "already_linked" } | { status: "link"; url: string }>("/api/whatsapp", { method: "POST" });
  return body.status === "link" ? body.url : null;
}

/** Unlinks the caller's WhatsApp from Puffle. */
export async function disconnectWhatsApp(): Promise<void> {
  await request<{ ok: true }>("/api/whatsapp", { method: "DELETE" });
}

/** Replaces the org logo with base64 image bytes. Admin only. */
export async function uploadOrganizationLogo(data: string): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>("/api/organization/logo", {
    method: "PUT",
    body: JSON.stringify({ data })
  });
  return body.organization;
}

/** Removes the org logo. Admin only. */
export async function removeOrganizationLogo(): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>("/api/organization/logo", { method: "DELETE" });
  return body.organization;
}

/**
 * Asks for the org to have a logo, fetched from the founder's company site
 * when it has none yet. Answers whether it has one now.
 */
export async function ensureOrganizationLogo(): Promise<boolean> {
  const body = await request<{ logo: boolean }>("/api/organization/logo", { method: "POST" });
  return body.logo;
}

/**
 * Asks for the signed-in person to have a picture, fetched from the account
 * they signed in with when Clerk holds none. Answers whether they have one now.
 */
export async function ensureProfilePicture(): Promise<boolean> {
  const body = await request<{ picture: boolean }>("/api/organization/picture", { method: "POST" });
  return body.picture;
}

/** Invites someone by email. Answers with the org as it now stands. */
export async function inviteOrgMember(email: string, role: OrgMemberRole): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>("/api/organization/invitations", {
    method: "POST",
    body: JSON.stringify({ email, role })
  });
  return body.organization;
}

export async function revokeOrgInvitation(invitationId: string): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>(
    `/api/organization/invitations?id=${encodeURIComponent(invitationId)}`,
    { method: "DELETE" }
  );
  return body.organization;
}

export async function removeOrgMember(userId: string): Promise<OrgDirectory> {
  const body = await request<{ organization: OrgDirectory }>(
    `/api/organization/members?userId=${encodeURIComponent(userId)}`,
    { method: "DELETE" }
  );
  return body.organization;
}

/**
 * Creates an organization for a person who belongs to none. Returns the clerk
 * organization id, which the browser then makes active: the organization's own
 * puffle workspace is created the first time that active session reads it.
 */
export async function createOrganization(name: string): Promise<string> {
  const body = await request<{ clerkOrgId: string }>("/api/organization", {
    method: "POST",
    body: JSON.stringify({ name })
  });
  return body.clerkOrgId;
}

/**
 * The company workspace a work address puts a person in, placed on the spot
 * rather than waited for from the Clerk webhook. Null for a shared provider
 * address, which is when the create-workspace form is the right thing to show.
 */
export async function getCompanyOrganization(): Promise<{ companyOrganizationId: string | null; workspaceClaimed: boolean }> {
  const body = await request<{ companyOrganizationId: string | null; workspaceClaimed?: boolean }>("/api/organization?scope=person");
  return { companyOrganizationId: body.companyOrganizationId, workspaceClaimed: body.workspaceClaimed === true };
}

/** The note Memory opens first: the organization package's index. */
export const MEMORY_FIRST_NOTE = "org/index.md";

const memoryTreeRead = () => shellRead<MemoryPackageTree[]>(
  ["memory"],
  async () => (await request<{ packages: MemoryPackageTree[] }>("/api/memory")).packages,
  { persist: true }
);

/** Narrowed under `memory`, so every write that invalidates the tree forgets its notes too. */
export const memoryFileKey = (path: string): QueryKey => ["memory", "file", path];

const memoryFileRead = (path: string) => shellRead<MemoryFile>(
  memoryFileKey(path),
  async () => (await request<{ file: MemoryFile }>(`/api/memory/file?path=${encodeURIComponent(path)}`)).file,
  { persist: true }
);

export async function getMemoryTree(): Promise<MemoryPackageTree[]> {
  return runRead(memoryTreeRead());
}

/** One note as stored, with its revision history newest first. */
export async function getMemoryFile(path: string): Promise<MemoryFile> {
  return runRead(memoryFileRead(path));
}

/** Starts reading a note a pointer is on its way to; opening it then joins the read. */
export function prefetchMemoryFile(path: string): void {
  prefetchUnlessFresh(memoryFileRead(path));
}

export async function getMemoryRevision(path: string, revision: number): Promise<string> {
  const body = await request<{ content: string }>(
    `/api/memory/revision?path=${encodeURIComponent(path)}&revision=${revision}`
  );
  return body.content;
}

export interface MemoryProposal {
  proposalId: string;
  proposalGroupId: string | null;
  path: string;
  content: string;
  reason: string;
  expectedRevision: number | null;
  proposedAt: string;
}

const memoryProposalsRead = () => shellRead<MemoryProposal[]>(
  ["memory", "proposals"],
  async () => (await request<{ proposals: MemoryProposal[] }>("/api/memory/proposals")).proposals,
  { persist: true }
);

/** Shared notes the background pass wants to write, waiting on a member's approval. */
export async function getMemoryProposals(sessionId?: string): Promise<MemoryProposal[]> {
  if (sessionId === undefined) return runRead(memoryProposalsRead());
  const body = await request<{ proposals: MemoryProposal[] }>(`/api/memory/proposals?sessionId=${encodeURIComponent(sessionId)}`);
  return body.proposals;
}

export interface MemoryExtractionRun {
  sessionId: string;
  turnId: string;
  status: "written" | "skipped" | "failed";
  gate: number | null;
  reason: string | null;
  written: string[];
  proposed: string[];
  refused: { path: string; detail: string }[];
  observedPluginSlugs: string[];
  eligibleSharedPluginSlugs: string[];
  seededPluginSlugs: string[];
  ranAt: string;
}

const memoryExtractionsRead = () => shellRead<MemoryExtractionRun[]>(
  ["memory", "extractions"],
  async () => (await request<{ runs: MemoryExtractionRun[] }>("/api/memory/extractions")).runs,
  { persist: true }
);

/** The most recent memory passes over finished turns, newest first. `sessionId` narrows to one chat. */
export async function getMemoryExtractions(sessionId?: string): Promise<MemoryExtractionRun[]> {
  if (sessionId === undefined) return runRead(memoryExtractionsRead());
  const body = await request<{ runs: MemoryExtractionRun[] }>(`/api/memory/extractions?sessionId=${encodeURIComponent(sessionId)}`);
  return body.runs;
}

/**
 * The reads each page makes as it opens, beyond the ones the shell already
 * starts at boot. They start beside the shell's reads when the page is the
 * one addressed, and as a pointer heads to its link, so the page usually
 * finds its answers waiting. Memory's first note is among them, so it is read
 * beside the tree instead of after it.
 */
const PAGE_READS: Partial<Record<ConsoleView, () => ShellRead<unknown>[]>> = {
  memory: () => [memoryTreeRead(), memoryFileRead(MEMORY_FIRST_NOTE), memoryProposalsRead(), memoryExtractionsRead()],
  connections: () => [connectionsRead(), organizationRead(), channelsRead()],
  organization: () => [organizationRead()],
  members: () => [organizationRead()],
  drives: () => [drivesRead(), organizationRead()],
  environment: () => [envVariablesRead(), organizationRead()],
  models: () => [modelAccountRead(true)]
};

function pageReads(view: ConsoleView | null): ShellRead<unknown>[] {
  return view === null ? [] : PAGE_READS[view]?.() ?? [];
}

/** Starts a page's reads early, for a pointer on its way to it; the page's own reads join them. */
export function prefetchConsolePage(view: ConsoleView): void {
  for (const read of pageReads(view)) prefetchUnlessFresh(read);
}

export async function decideMemoryProposal(
  proposalId: string,
  decision: "approve" | "reject"
): Promise<{ status: "approved" | "rejected" | "stale" | "not_pending"; detail?: string }> {
  return request("/api/memory/proposals", { method: "POST", body: JSON.stringify({ proposalId, decision }) });
}

export async function decideMemoryProposalGroup(
  proposalGroupId: string,
  decision: "approve" | "reject"
): Promise<{
  status: "approved" | "rejected" | "stale" | "not_pending";
  detail?: string;
  finalStatus?: "approved" | "rejected" | "stale" | "mixed";
}> {
  return request("/api/memory/proposals", { method: "POST", body: JSON.stringify({ proposalGroupId, decision }) });
}

export async function searchMemory(query: string): Promise<MemorySearchLine[]> {
  const body = await request<{ lines: MemorySearchLine[] }>(`/api/memory/search?q=${encodeURIComponent(query)}`);
  return body.lines;
}

/**
 * Starts every read the shell makes on its way to the first chat, the moment
 * the signed-in organization is known, so they run side by side with the
 * access check instead of one after another behind it. Each read the shell
 * then makes joins its request or takes its answer; see `prefetchQuery`.
 * The addressed page's own reads start here too, since that page mounts only
 * once the shell is up. Plugins is otherwise left out on purpose: Executor is
 * a remote dependency and that pane reads only when it opens.
 */
const startupReads: ShellRead<unknown>[] = [];

/** Adds a read the shell prefetches at startup, for screens that live outside this module. */
export function addStartupRead<T>(read: ShellRead<T>): void {
  startupReads.push(read as ShellRead<unknown>);
}

export function prefetchConsoleShell(page: ConsoleView | null = null): void {
  const reads: ShellRead<unknown>[] = [
    ...pageReads(page),
    ...startupReads,
    sessionRead(),
    chatsRead(undefined, "mine"),
    onboardingRead(),
    tourRead(),
    channelsRead(),
    skillsRead(),
    instructionsRead(),
    agentsRead(),
    setupRead(),
    modelRead(),
    // Models reads the account with its connections instead, among its page reads.
    ...(page === "models" ? [] : [modelAccountRead(false)])
  ];
  // Direct-chat bootstrap owns an abort signal, so it cannot consume a
  // shared prefetch. Let startup issue its single cancellable request.
  for (const read of reads) void prefetchQuery(read.key, read.load, read.options);
}

const FETCH_RETRIES = 2;
const FETCH_RETRY_DELAY_MS = 300;

/**
 * The cached resources a write to each API path can change. A path outside
 * this table changes nothing the console caches. A new cached read whose
 * writes are not listed here would keep painting what it read before them.
 */
const MUTATION_INVALIDATIONS: Array<readonly [RegExp, readonly string[]]> = [
  [/^\/api\/chats\/[^/]+\/agent-edits(?:\/[^/?]+)?(?:[/?]|$)/, ["agents", "setup", "chats", "chat"]],
  [/^\/api\/chats\/[^/]+\/sharing(?:[/?]|$)/, ["chat-sharing", "chats", "chat"]],
  [/^\/api\/chats(?:[/?]|$)/, ["chats", "chat"]],
  [/^\/api\/skills(?:[/?]|$)/, ["skills", "setup"]],
  [/^\/api\/instructions(?:[/?]|$)/, ["instructions", "setup"]],
  [/^\/api\/agents(?:[/?]|$)/, ["agents", "setup"]],
  [/^\/api\/(?:connections|approvals)(?:[/?]|$)/, ["connections", "setup"]],
  [/^\/api\/slack(?:[/?]|$)/, ["channels", "setup"]],
  [/^\/api\/setup(?:[/?]|$)/, ["setup", "billing", "billing-access"]],
  [/^\/api\/onboarding(?:[/?]|$)/, ["onboarding"]],
  [/^\/api\/tour(?:[/?]|$)/, ["tour"]],
  // An API key and the Claude subscription are separate records: changing one
  // must not forget the other, or the next Models visit waits on a skeleton.
  [/^\/api\/model-keys(?:[/?]|$)/, ["model", "model-account", "model-keys", "setup"]],
  [/^\/api\/model-account\/claude(?:[/?]|$)/, ["model", "model-account", "claude-account", "setup"]],
  [/^\/api\/model(?:-account)?(?:[/?]|$)/, ["model", "model-account", "model-keys", "claude-account", "setup"]],
  // Sign-in fills a missing picture or logo; that must not wipe the cached
  // Recents and setup card the shell paints from.
  [/^\/api\/organization\/(?:picture|logo)(?:[/?]|$)/, ["organization"]],
  [/^\/api\/organization(?:[/?]|$)/, ["organization", "chats", "setup"]],
  [/^\/api\/drives(?:[/?]|$)/, ["drives", "setup"]],
  [/^\/api\/memory(?:[/?]|$)/, ["memory", "setup"]],
  [/^\/api\/env-variables(?:[/?]|$)/, ["env-variables"]]
];

/** Adds the cached resources a write to API paths outside this module can change. */
export function addMutationInvalidation(path: RegExp, resources: readonly string[]): void {
  MUTATION_INVALIDATIONS.push([path, resources]);
}

function mutationInvalidations(path: string): readonly string[] {
  return MUTATION_INVALIDATIONS.find(([pattern]) => pattern.test(path))?.[1] ?? [];
}

/**
 * Writes that change something the server keeps a short per-process copy of.
 * After one, the next read of that resource asks the server to skip its copy
 * (`SERVER_FRESH_HEADER`), because a different process may serve that read.
 * The startup POSTs that only fill in a missing picture or logo are left out,
 * so loading a page never costs a fresh read.
 */
const SERVER_FRESH_AFTER_WRITES: ReadonlyArray<readonly [method: string, path: RegExp, resource: string]> = [
  ["PATCH", /^\/api\/organization(?:\?|$)/, "organization"],
  ["PUT", /^\/api\/organization\/logo(?:\?|$)/, "organization"],
  ["DELETE", /^\/api\/organization\/logo(?:\?|$)/, "organization"],
  ["POST", /^\/api\/organization\/invitations(?:\?|$)/, "organization"],
  ["DELETE", /^\/api\/organization\/(?:invitations|members)(?:\?|$)/, "organization"]
];
const SERVER_FRESH_HEADER = "x-puffle-fresh";
const serverFreshPending = new Set<string>();

function markServerFresh(method: string | undefined, path: string): void {
  const verb = method?.toUpperCase();
  for (const [writeMethod, pattern, resource] of SERVER_FRESH_AFTER_WRITES) {
    if (writeMethod === verb && pattern.test(path)) serverFreshPending.add(resource);
  }
}

/** Whether a write changed `resource` since its last read, clearing the mark. */
function takeServerFresh(resource: string): boolean {
  return serverFreshPending.delete(resource);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSafeMethod(method?: string): boolean {
  return method === undefined || /^(GET|HEAD|OPTIONS|TRACE)$/i.test(method);
}

function shouldRetryFetch(cause: unknown, attempt: number, method?: string): boolean {
  if (attempt >= FETCH_RETRIES) return false;
  if (cause instanceof DOMException && cause.name === "AbortError") return false;
  // A failed token lookup precedes dispatch. Keep its one fresh-token retry
  // bounded, without treating the provider failure as a server response.
  if (cause instanceof SessionTokenLookupError) return attempt === 0 && !terminalChatReadAuthError(cause);
  if (cause instanceof ApiError) {
    if (cause.status === 429) return true;
    // The console's auth wrapper refuses before any work runs, so one retry with
    // a fresh session token is safe for every method. A Clerk token that lapsed
    // during a long request should not look like a signed-out person.
    if (cause.status === 401) return attempt === 0;
    if (cause.status >= 500) return isSafeMethod(method);
    return false;
  }
  // Only retry network-level failures for read-only requests. Mutating requests
  // that failed after the body was written can already be committed, so replaying
  // them risks duplicate side effects.
  if (cause instanceof TypeError) return isSafeMethod(method);
  return false;
}

export interface ClaudeSubscriptionAccountEntry {
  account: string;
  label: string | null;
  configured: boolean;
  status: string;
  connectedAt: string | null;
  lastErrorCode: string | null;
  selected: boolean;
}

export interface ClaudeSubscriptionAccount {
  configured: boolean;
  status: string;
  connectedAt: string | null;
  lastErrorCode: string | null;
  /** The account Claude models use here, or null with none connected. */
  account?: string | null;
  accounts?: ClaudeSubscriptionAccountEntry[];
  /** The plan limits Claude last reported, from the most recent request made with this token. */
  usage?: { limits: Array<{ label: string; remainingPercent: number; resetsAt: string | null }>; observedAt: string } | null;
}

export async function getClaudeSubscriptionAccount(): Promise<ClaudeSubscriptionAccount> {
  return runRead(shellRead(["claude-account"], async () => {
    const { account } = await request<{ account: unknown }>("/api/model-account/claude");
    if (!isClaudeSubscriptionAccount(account)) throw new Error("Claude account unavailable");
    return account as ClaudeSubscriptionAccount;
  }, { persist: true }));
}

export async function connectClaudeSubscriptionAccount(
  token: string,
  options: { addAccount?: boolean; account?: string; label?: string } = {}
): Promise<ClaudeSubscriptionAccount> {
  return (await request<{ account: ClaudeSubscriptionAccount }>("/api/model-account/claude", { method: "POST", body: JSON.stringify({ token, ...options }) }, false, false)).account;
}

export async function selectClaudeSubscriptionAccount(account: string): Promise<ClaudeSubscriptionAccount> {
  return (await request<{ account: ClaudeSubscriptionAccount }>("/api/model-account/claude", { method: "PUT", body: JSON.stringify({ account }) })).account;
}

export async function disconnectClaudeSubscriptionAccount(account?: string): Promise<ClaudeSubscriptionAccount> {
  return (await request<{ account: ClaudeSubscriptionAccount }>(
    account === undefined ? "/api/model-account/claude" : `/api/model-account/claude?account=${encodeURIComponent(account)}`,
    { method: "DELETE" }
  )).account;
}

export async function request<T = unknown>(path: string, init: RequestInit = {}, freshToken = false, allowRetries = true, invalidate = true): Promise<T> {
  const method = init.method;
  const changed = !invalidate || method === undefined || method.toUpperCase() === "GET" ? [] : mutationInvalidations(path);
  // Forgotten before sending, so a read in flight cannot keep what it was told
  // before this write, and again after, so one answered meanwhile cannot either.
  invalidateQueries(...changed);
  const sessionToken = consoleApiSessionToken;
  const preview = typeof process !== "undefined"
    && typeof process.env.NEXT_PUBLIC_PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID === "string"
    && process.env.NEXT_PUBLIC_PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID.length > 0;
  let lastCause: unknown;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt += 1) {
    try {
      let token: string | null = null;
      if (sessionToken !== null) {
        try {
          token = await sessionToken({ skipCache: freshToken || attempt > 0 });
        } catch (cause) {
          if (preview) {
            // No request reached the server. Preserve lookup failures so a
            // temporary provider outage cannot masquerade as an auth refusal.
            throw cause instanceof SessionExpiredError || cause instanceof SessionTokenLookupError
              ? cause : new SessionTokenLookupError(cause);
          }
        }
      }
      if (preview && (typeof token !== "string" || token.length === 0)) {
        throw new ApiError("Could not authenticate this preview. Refresh the page or sign in again.", 401);
      }
      const headers = new Headers(init.headers);
      headers.set("content-type", "application/json");
      if (typeof token === "string" && token.length > 0) headers.set("authorization", `Bearer ${token}`);
      const response = await fetch(`${apiBase}${path}`, {
        ...init,
        credentials: "include",
        headers
      });
      if (response.status === 204) {
        invalidateQueries(...changed);
        markServerFresh(method, path);
        return {} as T;
      }
      const body = (await response.json().catch((cause: unknown) => {
        // A successful status is not a complete reply if its body was lost.
        if (response.ok) throw cause;
        return {};
      })) as { error?: string } & T;
      if (!response.ok) throw new ApiError(body.error ?? `request_failed_${response.status}`, response.status, body);
      invalidateQueries(...changed);
      markServerFresh(method, path);
      return body;
    } catch (cause) {
      lastCause = cause;
      if (!allowRetries || !shouldRetryFetch(cause, attempt, method)) break;
      await sleep(FETCH_RETRY_DELAY_MS * (attempt + 1));
    }
  }
  throw lastCause;
}
import type { AutomationWebhookSignatureScheme } from "@puffle/memory";

export interface ConnectionWaitCard {
  readonly callId: string;
  readonly service?: string;
  /** waiting, completed, expired or resolved. */
  readonly status: string;
  readonly card: Record<string, unknown>;
  /** When Puffle stops waiting for the person, as an ISO time. */
  readonly expiresAt?: string;
  /** For a resolved wait, the result its call returned. */
  readonly result?: Record<string, unknown>;
}

/** Cards for connect calls parked in this chat, keyed by their tool call id. */
export async function listConnectionWaits(session: string): Promise<readonly ConnectionWaitCard[]> {
  const body = await request<{ waits?: unknown }>("/api/connections/waits", {
    headers: { "x-puffle-session": session }
  });
  return Array.isArray(body.waits)
    ? body.waits.filter((wait): wait is ConnectionWaitCard => typeof wait === "object" && wait !== null
      && typeof (wait as { callId?: unknown }).callId === "string"
      && typeof (wait as { card?: unknown }).card === "object" && (wait as { card?: unknown }).card !== null)
    : [];
}
