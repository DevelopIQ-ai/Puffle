import {
  createAutomationAdapterRegistry,
  createAutomationDefinition,
  automationAppRequirementsDefinitionHash,
  createAutomationDefinitionWebhookEndpoint,
  deleteAutomationDefinition,
  initializeAutomationDefinitionSchedule,
  getAutomationDefinition,
  getActiveAutomationDefinitionWebhookEndpointForAutomation,
  getAutomationDefinitionRun,
  type AutomationDefinitionRun,
  listAutomationDefinitions,
  listAutomationDefinitionRunPage,
  setAutomationDefinitionSharing,
  setAutomationDefinitionWebhookSigning,
  updateAutomationDefinition,
  renameAutomationDefinition,
  setAutomationDefinitionAvatar,
  publishAutomationWebhookRoute,
  retireAutomationWebhookRoute,
  isByokModelChoice,
  isInternalPuffleModel,
  isOfferedPuffleModel,
  isPersonalCodexModelChoice,
  isPersonalClaudeModelChoice,
  open,
  seal,
  verifiedEmailInternalAccess,
  type AgentAvatarShape,
  type AgentAvatarTone,
  type AutomationAdapterRegistry,
  type AutomationDefinition,
  type AutomationGitHubTarget,
  type AutomationConnectionTarget,
  automationConnectionTargets,
  validateAutomationConnectionTargets,
  validateAutomationGitHubTargets,
  type ByokProvider,
  type AutomationDefinitionInput,
  type AutomationDefinitionOwnerAuthorizer,
  type AutomationDefinitionUpdateOptions,
  type AutomationDefinitionSharing,
  type AutomationDefinitionWebhookEndpoint,
  type AutomationWebhookSignatureScheme
} from "@puffle/memory";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { firstAutomationIntervalOccurrence, nextAutomationOccurrence, normalizeAutomationCron } from "./automation-schedule.ts";
import { memberSelectedClaudeIsLinked } from "./claude-link.ts";
import { normalizeSlackTarget } from "./slack-target.ts";
import { nativeSlackDestinationKey, validateNativeSlackDestinations } from "./native-slack-destination-validation.ts";
import { RETIRED_GOOGLE_INTEGRATIONS, retiredGoogleIntegration } from "./official-registrations.ts";
import { memberId, type OrgCaller } from "./org.ts";
import { memberByokProviders } from "./model-choice.ts";
import { automationCodexIsLinked } from "./codex-link.ts";
import { AUTOMATION_ACTION_LIMIT, AUTOMATION_NAME_LIMIT, AUTOMATION_WEBHOOK_WHEN_LIMIT } from "./system-catalog.ts";
import { captureAutomationTelemetry } from "./automation-telemetry.ts";

const scheduleV1 = z.object({
  type: z.literal("schedule"),
  version: z.literal(1),
  config: z.object({ cron: z.string(), timezone: z.string() }).strict()
}).strict();
const scheduleV2 = z.object({
  type: z.literal("schedule"),
  version: z.literal(2),
  config: z.object({
    everyDays: z.number().int().min(1).max(365),
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u),
    timezone: z.string()
  }).strict()
}).strict();
const manualV1 = z.object({
  type: z.literal("manual"),
  version: z.literal(1),
  config: z.object({}).strict()
}).strict();
/**
 * What starts a link agent, in words that finish "Runs when …", such as "a
 * Granola standup note is ready". It is for people reading the agent and never
 * changes when or how the agent runs.
 */
export const webhookRunsWhen = z.string().trim().min(1).max(AUTOMATION_WEBHOOK_WHEN_LIMIT);

/** Words about how a message reaches the agent, which mean nothing to the people reading the phrase. */
const DELIVERY_WORDS = /\b(web ?hooks?|links?|urls?|uris?|endpoints?|https?|apis?|payloads?|json|triggers?|callbacks?)\b/iu;

/** What Puffle is told when its phrase names the delivery instead of the event. */
export const PLAIN_RUNS_WHEN_MESSAGE =
  "Say what happens, in words a non-technical person would use, such as \"someone signs up for our product\" or \"a Linear issue is created or updated\". Do not mention webhooks, links, URLs, endpoints, APIs, payloads, JSON or triggers.";

/** Whether a "runs when" phrase names the event in plain words rather than how it is delivered. */
export function plainRunsWhen(phrase: string): boolean {
  return !DELIVERY_WORDS.test(phrase);
}

/** The phrase Puffle gives for a link agent: plain words about the event, never about the delivery. */
export const puffleRunsWhen = webhookRunsWhen.refine(plainRunsWhen, PLAIN_RUNS_WHEN_MESSAGE);
/** Names the sender gives an event (X-GitHub-Event, Linear-Event) and the body's top-level `action`. */
const webhookEventName = z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/u, "Use the sending app's event name, such as pull_request or issues");
const webhookActionName = z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,63}$/u, "Use the action value the sending app puts in the body, such as opened or closed");
const webhookV1 = z.object({
  type: z.literal("webhook"),
  version: z.literal(1),
  config: z.object({
    when: webhookRunsWhen.optional(),
    events: z.array(webhookEventName).min(1).max(20).optional(),
    actions: z.array(webhookActionName).min(1).max(20).optional()
  }).strict()
}).strict();
const webhookSelectionV1 = z.object({
  type: z.literal("webhook"),
  version: z.literal(1).optional().default(1),
  config: z.record(z.string(), z.unknown()).optional().default({}).describe(
    "Optional `when`: what starts this agent in plain words that finish \"Runs when …\", such as \"a Linear issue is created or updated\". Name the event in the sending app; never mention links, webhooks or URLs. " +
    "Optional `events` and `actions`: when the person names which events start the agent and the app says them (GitHub's event name, such as pull_request or issues, and the body's `action`, such as opened or closed), list them, for example events [\"pull_request\"] and actions [\"opened\"]. Other deliveries are acknowledged without starting a run. Omit both to start on every delivery."
  )
}).strict()
  .overwrite(({ config }) => ({ type: "webhook" as const, version: 1 as const, config: webhookConfig(config) }))
  .pipe(webhookV1);

const driveConfig = z.object({
  driveId: z.string().uuid()
}).strict();
const driveV1 = z.object({
  type: z.literal("drive"),
  version: z.literal(1),
  config: driveConfig
}).strict();
const driveSelectionV1 = z.object({
  type: z.literal("drive"),
  version: z.literal(1).optional().default(1),
  config: z.object({
    driveId: z.string().uuid().describe("The drive that starts this agent when a file lands in it: a `driveId` from the `drives` tool's `list`."
    )
  }).strict()
}).strict()
  .overwrite(({ config }) => ({ type: "drive" as const, version: 1 as const, config: { driveId: config.driveId } }))
  .pipe(driveV1);

/**
 * Keeps only a stated "runs when" phrase, without a leading "when" or a closing
 * period, since every place that shows it supplies its own. Anything else in a
 * link trigger's settings is dropped, and an empty phrase saves none at all.
 */
function webhookWhenConfig(when: unknown): { when?: string } {
  if (typeof when !== "string") return {};
  const phrase = when.trim().replace(/^when\s+/iu, "").replace(/\.+$/u, "").trim();
  return phrase === "" ? {} : { when: phrase };
}

/**
 * A link trigger's settings: its phrase, and the events and actions that start
 * it, lower-cased and without repeats. An empty list is no filter. Anything
 * else is dropped, as before.
 */
function webhookConfig(config: unknown): { when?: string; events?: unknown[]; actions?: unknown[] } {
  const value = config !== null && typeof config === "object" ? config as Record<string, unknown> : {};
  const names = (list: unknown): unknown[] | undefined => {
    if (!Array.isArray(list)) return undefined;
    const normalized = [...new Set(list.map(item => typeof item === "string" ? item.trim().toLowerCase() : item))];
    return normalized.length === 0 ? undefined : normalized;
  };
  const events = names(value.events);
  const actions = names(value.actions);
  return { ...webhookWhenConfig(value.when), ...(events ? { events } : {}), ...(actions ? { actions } : {}) };
}

/**
 * A link trigger Puffle writes says what starts the agent when Puffle knows it:
 * the phrase it gave at creation, or the one the agent already had. Puffle
 * rarely restates it, so an edit that leaves it out does not erase it. The
 * console's own saves never come through here, so emptying the field there
 * does clear it.
 */
export function webhookTriggerWithWhen(trigger: unknown, knownWhen: string | undefined): NormalizedDirectAutomationTrigger {
  const parsed = directAutomationTriggerInput.parse(trigger);
  if (parsed.type !== "webhook" || parsed.config.when !== undefined) return parsed;
  return directAutomationTriggerInput.parse({ ...parsed, config: { ...parsed.config, ...webhookWhenConfig(knownWhen) } });
}

/** What a saved link trigger says starts its agent, if it says. */
export function webhookTriggerWhen(trigger: unknown): string | undefined {
  const parsed = directAutomationTriggerInput.safeParse(trigger);
  return parsed.success && parsed.data.type === "webhook" ? parsed.data.config.when : undefined;
}

export const directAutomationTriggerInput = z.union([scheduleV1, scheduleV2, webhookSelectionV1, driveSelectionV1, manualV1]);
export type DirectAutomationTriggerInput = z.input<typeof directAutomationTriggerInput>;
type NormalizedDirectAutomationTrigger = z.output<typeof directAutomationTriggerInput>;

export interface DirectAutomationDefinitionInput {
  automationId?: string;
  /** Refuse the save when the locked definition is not this version, so an edit made after the caller read it is never overwritten. */
  expectedUpdatedAt?: Date;
  /** Keep a pending scheduled occurrence when an edit does not change its trigger. */
  preserveSchedule?: boolean;
  name: string;
  description?: string;
  standingInstructions: string;
  githubTargets?: AutomationGitHubTarget[];
  connectionTargets?: AutomationConnectionTarget[];
  trigger: DirectAutomationTriggerInput;
  destinations: Array<{ destinationId: string; type: string; version: number; config: unknown }>;
  model: string;
  titleGuidance: string;
  memory: string;
  enabled?: boolean;
}

export const automationGitHubTargetsInput = z.array(z.object({
  connection: z.string().regex(/^github\.org\.[A-Za-z0-9_-]{1,64}$/u),
  repository: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/u),
  ownerId: z.string().regex(/^[1-9][0-9]{0,19}$/u),
}).strict()).min(1).max(30).refine(value => {
  try { validateAutomationGitHubTargets(value); return true; } catch { return false; }
}, "Use distinct, shared GitHub targets and verified repository and owner IDs.");

export const automationConnectionTargetSelection = z.object({
  connection: z.string().regex(/^[a-z][a-z0-9_-]{0,63}\.org\.[A-Za-z0-9_-]{1,64}$/u),
  resource: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  locator: z.string().trim().min(1).max(256),
  identity: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u), z.string().min(1).max(128))
}).strict();
export const automationConnectionTargetsInput = z.array(automationConnectionTargetSelection).min(1).max(30).refine(value => {
  try { validateAutomationConnectionTargets(value); return true; } catch { return false; }
}, "Use distinct shared connection targets with verified provider identities.");
export const automationConnectionTargetSelectionsInput = z.array(automationConnectionTargetSelection.partial({ identity: true })).min(1).max(30);
type DirectAutomationDefinitionAuthoringInput = Omit<DirectAutomationDefinitionInput, "connectionTargets"> & {
  connectionTargets?: z.infer<typeof automationConnectionTargetSelectionsInput>;
};

export class ConnectionTargetsNotSavedError extends Error {
  constructor() { super("connection_target_unverified"); }
}

export type SavedDirectAutomationDefinition = AutomationDefinition & {
  webhookEndpoint?: Pick<AutomationDefinitionWebhookEndpoint, "endpointId" | "generation" | "publicRouteId" | "signatureScheme" | "signingRequired" | "state">;
  webhookEndpointCreated?: true;
};

function projectSavedWebhookEndpoint(endpoint: AutomationDefinitionWebhookEndpoint): NonNullable<SavedDirectAutomationDefinition["webhookEndpoint"]> {
  return {
    endpointId: endpoint.endpointId,
    generation: endpoint.generation,
    publicRouteId: endpoint.publicRouteId,
    signatureScheme: endpoint.signatureScheme,
    signingRequired: endpoint.signingRequired,
    state: endpoint.state
  };
}

type VerifiedAutomationMember = Pick<OrgCaller, "orgId" | "principalId" | "clerkUserId" | "clerkOrganizationId"> & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">>;

export class AutomationDefinitionStaleError extends Error {
  constructor() {
    super("This agent was edited after the change was proposed. Ask again to get a fresh proposal.");
    this.name = "AutomationDefinitionStaleError";
  }
}

export class AutomationDefinitionOwnershipError extends Error {
  constructor(action = "change") {
    super(`Only this agent's owner can ${action} it.`);
    this.name = "AutomationDefinitionOwnershipError";
  }
}

/** Missing or cross-organization ownership information denies the match. */
export function automationDefinitionOwnedBy(
  definition: Pick<AutomationDefinition, "owner">,
  owner: { principalId: string; clerkOrganizationId: string }
): boolean {
  return definition.owner?.principalId === owner.principalId &&
    definition.owner?.clerkOrganizationId === owner.clerkOrganizationId;
}

/**
 * Who may save an automation's settings: its owner, a member the owner shared
 * it with, or everyone when sharing is org-wide. Deletion and sharing changes
 * are not covered; they stay with the owner. Editors must share the
 * definition's organization, so a grant in another org never applies.
 */
export function automationDefinitionEditableBy(
  definition: Pick<AutomationDefinition, "owner"> & { sharing?: AutomationDefinitionSharing },
  caller: { principalId: string; clerkOrganizationId: string }
): boolean {
  if (automationDefinitionOwnedBy(definition, caller)) return true;
  if (definition.owner?.clerkOrganizationId !== caller.clerkOrganizationId) return false;
  return definition.sharing?.orgWide === true || (definition.sharing?.editors ?? []).includes(caller.principalId);
}

/**
 * Whether a member may see an agent at all. An agent is private to its owner
 * until they share it, and whoever may edit it may also see it and its runs.
 */
export function automationDefinitionVisibleTo(
  definition: Pick<AutomationDefinition, "owner"> & { sharing?: AutomationDefinitionSharing },
  caller: { principalId: string; clerkOrganizationId: string }
): boolean {
  // An agent saved before owners were recorded stays visible to the workspace.
  if (!definition.owner) return true;
  if (definition.owner.clerkOrganizationId !== caller.clerkOrganizationId) return false;
  const member = clerkUserId(caller.principalId);
  return clerkUserId(definition.owner.principalId) === member || definition.sharing?.orgWide === true
    || (definition.sharing?.editors ?? []).some(editor => clerkUserId(editor) === member);
}

function clerkUserId(principalId: string): string {
  return principalId.replace(/^clerk:/u, "");
}

const schedule = scheduleV1.shape.config;
const intervalSchedule = scheduleV2.shape.config;
const webhook = webhookV1.shape.config;
const externalConnection = z.string().max(200).regex(/^[a-z0-9][a-z0-9_-]{0,63}\.(org|user)\.[A-Za-z0-9_-]{1,64}$/u);
const destinationName = z.string().trim().max(200).optional();
const slackThreadTs = z.string().trim().regex(/^\d{1,20}\.\d{1,20}$/u).optional();
const slack = z.object({
  target: z.string().trim().min(1).max(255),
  threadTs: slackThreadTs,
  connection: externalConnection.optional(),
  workspace: z.string().trim().min(1).max(200).optional(),
  workspaceName: destinationName,
  channelName: destinationName
}).strict().refine(
  config => Boolean(config.connection) !== Boolean(config.workspace),
  "Choose either a native workspace or an external connection for this Slack destination"
);
const email = z.object({ target: z.string().trim().email().max(320), connection: externalConnection.optional() }).strict();
const SEALED = /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
export const WEBHOOK_DESTINATION_FORMATS = ["json", "slack", "discord", "teams"] as const;
// An outgoing webhook URL is often itself the credential (Slack, Discord and
// Teams put a token in the path), so it is sealed when saved and only its
// ciphertext and host are kept. A plain url is accepted only on the way in.
const webhookDestination = z.object({
  url: z.string().trim().url().max(2048).optional(),
  sealedUrl: z.string().regex(SEALED).max(4096).optional(),
  host: z.string().trim().min(1).max(253).optional(),
  format: z.enum(WEBHOOK_DESTINATION_FORMATS).optional(),
  secret: z.string().trim().regex(/^whsec_[A-Za-z0-9+/=]{24,}$/u, "Use a Standard Webhooks secret that starts with whsec_").optional(),
  sealedSecret: z.string().regex(SEALED).max(4096).optional()
}).strict();

/** The format a known chat service's incoming webhook expects; plain JSON otherwise. */
export function inferredWebhookFormat(url: URL): (typeof WEBHOOK_DESTINATION_FORMATS)[number] {
  const host = url.hostname.toLowerCase();
  if ((host === "discord.com" || host === "discordapp.com" || host.endsWith(".discord.com")) && url.pathname.startsWith("/api/webhooks/")) return "discord";
  if (host === "hooks.slack.com") return "slack";
  if (host.endsWith(".webhook.office.com") || host.endsWith(".logic.azure.com")) return "teams";
  return "json";
}

function webhookDestinationConfig(config: unknown) {
  const parsed = webhookDestination.parse(config);
  if (parsed.url !== undefined) {
    const url = new URL(parsed.url);
    if (url.protocol !== "https:") throw new Error("A webhook destination must use an https URL");
    if (url.username || url.password) throw new Error("Put no username or password in a webhook destination URL");
    return { sealedUrl: seal(url.toString()), host: url.hostname.toLowerCase(), format: parsed.format ?? inferredWebhookFormat(url),
      ...(parsed.secret ? { sealedSecret: seal(parsed.secret) } : parsed.sealedSecret ? { sealedSecret: parsed.sealedSecret } : {}) };
  }
  if (parsed.sealedUrl === undefined || parsed.host === undefined) throw new Error("A webhook destination needs its https URL");
  const url = new URL(open(parsed.sealedUrl));
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("A webhook destination must use an https URL without a username or password");
  if (parsed.host.toLowerCase() !== url.hostname.toLowerCase()) throw new Error("The webhook host does not match its saved URL");
  return { sealedUrl: parsed.sealedUrl, host: parsed.host.toLowerCase(), format: parsed.format ?? inferredWebhookFormat(url),
    ...(parsed.secret ? { sealedSecret: seal(parsed.secret) } : parsed.sealedSecret ? { sealedSecret: parsed.sealedSecret } : {}) };
}
// A chat destination is never saved on a definition: the mention path injects
// it per run so the answer lands inside the invoking console chat. target is
// that chat's session id; request is the member's message for the transcript.
const chatDestination = z.object({
  target: z.string().trim().min(1).max(255),
  request: z.string().max(8000),
  speakerId: z.string().trim().max(255).optional()
}).strict();

function normalizeTimezone(value: string): string {
  const timezone = value.trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
  } catch {
    throw new Error("Schedule timezone must be a valid IANA timezone");
  }
  return timezone;
}

function boundedText(value: string, label: string, limit: number, required = false): string {
  const normalized = value.trim();
  if (required && !normalized) throw new Error(`${label} is required`);
  if (normalized.length > limit) throw new Error(`${label} must be at most ${limit} characters`);
  return normalized;
}

export const directAutomationAdapters = createAutomationAdapterRegistry({
  triggers: [
    { type: "manual", version: 1, validate: config => manualV1.shape.config.parse(config) },
    {
      type: "schedule",
      version: 1,
      validate: config => {
        const parsed = schedule.parse(config);
        return { cron: normalizeAutomationCron(parsed.cron), timezone: normalizeTimezone(parsed.timezone) };
      }
    },
    {
      type: "schedule",
      version: 2,
      validate: config => {
        const parsed = intervalSchedule.parse(config);
        return { ...parsed, timezone: normalizeTimezone(parsed.timezone) };
      }
    },
    // Settings this trigger no longer keeps are dropped rather than refused, so
    // an agent saved with them stays readable.
    { type: "webhook", version: 1, validate: config => webhook.parse(webhookConfig(config)) },
    { type: "drive", version: 1, validate: config => driveConfig.parse(config) }
  ],
  destinations: [
    { type: "slack", version: 1, validate: config => {
      const parsed = slack.parse(config);
      const target = normalizeSlackTarget(parsed.target);
      if (target.toLowerCase() === "me") {
        throw new Error("Choose a Slack channel or direct-message conversation before saving an agent");
      }
      return { ...parsed, target };
    } },
    { type: "email", version: 1, validate: config => {
      const parsed = email.parse(config);
      return { ...parsed, target: parsed.target.toLowerCase() };
    } },
    { type: "chat", version: 1, validate: config => chatDestination.parse(config) },
    { type: "webhook", version: 1, validate: webhookDestinationConfig }
  ]
});

export interface DirectAutomationDefinitionDependencies {
  save(input: AutomationDefinitionInput, adapters: AutomationAdapterRegistry, authorizeOwner: AutomationDefinitionOwnerAuthorizer, options?: { generateName?: boolean }): Promise<AutomationDefinition>;
  update?(input: AutomationDefinitionInput & { automationId: string }, adapters: AutomationAdapterRegistry, authorizeOwner: AutomationDefinitionOwnerAuthorizer, authorizeExisting?: (existing: AutomationDefinition) => Promise<void>,
    options?: AutomationDefinitionUpdateOptions): Promise<AutomationDefinition>;
  initializeSchedule?(input: { orgId: string; automationId: string; nextFireAt: Date; replace?: boolean }): Promise<boolean>;
  registerWebhook?(input: { definition: AutomationDefinition; authorizeOwner: AutomationDefinitionOwnerAuthorizer }): Promise<AutomationDefinitionWebhookEndpoint>;
  getWebhookEndpoint?(orgId: string, automationId: string): Promise<AutomationDefinitionWebhookEndpoint | null>;
  getDefinition?(orgId: string, automationId: string): Promise<AutomationDefinition | null>;
  rename?(input: { orgId: string; automationId: string; name: string }, adapters: AutomationAdapterRegistry, authorizeExisting: (existing: AutomationDefinition) => Promise<void>): Promise<AutomationDefinition>;
  setAvatar?(input: { orgId: string; automationId: string } & AgentAvatarChange, adapters: AutomationAdapterRegistry, authorizeExisting: (existing: AutomationDefinition) => Promise<void>): Promise<AutomationDefinition>;
  setSharing?(orgId: string, automationId: string, sharing: AutomationDefinitionSharing): Promise<AutomationDefinition | null>;
  memberByokProviders?(principalId: string): Promise<ByokProvider[]>;
  ownerCodexIsLinked?: typeof automationCodexIsLinked;
  ownerClaudeIsLinked?(principalId: string, orgId: string): Promise<boolean>;
  memberInternalAccess?(principalId: string): Promise<boolean>;
  validateNativeSlackDestinations?: (...args: Parameters<typeof validateNativeSlackDestinations>) => Promise<Map<string, string> | void>;
  memberCanReachDrive?(orgId: string, memberId: string, driveId: string): Promise<boolean>;
  resolveConnectionTargets?(caller: VerifiedAutomationMember, selections: NonNullable<DirectAutomationDefinitionAuthoringInput["connectionTargets"]>, existing: AutomationConnectionTarget[] | undefined): Promise<AutomationConnectionTarget[]>;
  now?(): Date;
}

const defaultDependencies: DirectAutomationDefinitionDependencies = {
  resolveConnectionTargets: async (caller, selections, existing) =>
    (await import("./automation-dependencies.ts")).resolveAutomationConnectionTargets({ ...caller, principalType: "user" }, selections, existing),
  save: createAutomationDefinition,
  memberByokProviders: (principalId) => memberByokProviders(principalId),
  ownerCodexIsLinked: automationCodexIsLinked,
  ownerClaudeIsLinked: (principalId, orgId) => memberSelectedClaudeIsLinked(orgId, principalId),
  memberInternalAccess: (principalId) => verifiedEmailInternalAccess(principalId),
  update: updateAutomationDefinition,
  rename: renameAutomationDefinition,
  setAvatar: setAutomationDefinitionAvatar,
  initializeSchedule: input => initializeAutomationDefinitionSchedule(input, directAutomationAdapters),
  registerWebhook: async ({ definition, authorizeOwner }) => {
    const endpoint = await createAutomationDefinitionWebhookEndpoint({
      orgId: definition.orgId,
      automationId: definition.automationId,
      publicRouteId: randomBytes(24).toString("base64url"),
      sealedSecret: seal(randomBytes(32).toString("base64url")),
      signatureScheme: "puffle-hmac",
      signingRequired: false
    }, directAutomationAdapters, authorizeOwner);
    await publishAutomationWebhookRoute({
      publicRouteId: endpoint.publicRouteId,
      tenantId: endpoint.orgId,
      automationId: endpoint.automationId,
      endpointId: endpoint.endpointId,
      generation: endpoint.generation
    });
    return endpoint;
  },
  getWebhookEndpoint: getActiveAutomationDefinitionWebhookEndpointForAutomation,
  memberCanReachDrive: async (orgId, member, driveId) =>
    (await (await import("./drives-store.ts")).getDrive(orgId, member, driveId)) !== null,
  getDefinition: (orgId, automationId) => getAutomationDefinition(orgId, automationId, directAutomationAdapters),
  setSharing: (orgId, automationId, sharing) => setAutomationDefinitionSharing(orgId, automationId, sharing, directAutomationAdapters)
};

export function listDirectAutomationDefinitions(orgId: string): Promise<AutomationDefinition[]> {
  return listAutomationDefinitions(orgId, directAutomationAdapters);
}

export function getDirectAutomationDefinition(orgId: string, automationId: string): Promise<AutomationDefinition | null> {
  return getAutomationDefinition(orgId, automationId, directAutomationAdapters);
}

export function getDirectAutomationWebhookEndpoint(orgId: string, automationId: string): Promise<AutomationDefinitionWebhookEndpoint | null> {
  return getActiveAutomationDefinitionWebhookEndpointForAutomation(orgId, automationId);
}

/** Retires public trigger routes while retaining the direct run history they created. */
export async function deleteDirectAutomationDefinition(orgId: string, automationId: string,
  departure?: { clerkUserId: string; sourceVersion: number }): Promise<boolean> {
  const existing = await getDirectAutomationDefinition(orgId, automationId);
  if (!existing) return false;
  const endpoints = departure
    ? await (await import("@puffle/memory")).withClerkMembershipDeparture({ tenantId: orgId, ...departure },
      () => deleteAutomationDefinition(orgId, automationId))
    : await deleteAutomationDefinition(orgId, automationId);
  if (endpoints === null) return false;
  await Promise.all(endpoints.map(endpoint => retireAutomationWebhookRoute({
    publicRouteId: endpoint.publicRouteId,
    tenantId: endpoint.orgId,
    endpointId: endpoint.endpointId,
    generation: endpoint.generation
  }).catch(() => false)));
  captureAutomationTelemetry({
    event: "automation_definition_changed",
    memberId: existing.owner.principalId,
    orgId,
    automationId,
    action: "deleted",
    enabled: false,
    triggerType: existing.trigger.type,
    triggerVersion: existing.trigger.version,
    destinationCount: existing.destinations.length
  });
  return true;
}

/**
 * Requires (or stops requiring) signed deliveries on an agent's webhook. Only
 * the owner may change it. The owner supplies the secret their sender signs
 * with; it is sealed at once and never read back. The endpoint keeps its URL
 * and moves to a new generation, so a previous secret stops working when the
 * route is republished. Turning signing off seals a fresh random secret that
 * nobody holds.
 */
export async function setDirectAutomationWebhookSigning(
  caller: VerifiedAutomationMember,
  input: { automationId: string; signingRequired: boolean; secret?: string; scheme?: AutomationWebhookSignatureScheme }
): Promise<AutomationDefinitionWebhookEndpoint | null> {
  if (input.signingRequired && (typeof input.secret !== "string" || !WEBHOOK_SECRET.test(input.secret))) {
    throw new Error("webhook signing secret must be 32 to 512 printable characters");
  }
  const owner = { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId };
  const existing = await getDirectAutomationDefinition(caller.orgId, input.automationId);
  if (existing === null) return null;
  if (!automationDefinitionOwnedBy(existing, owner)) throw new AutomationDefinitionOwnershipError();
  const secret = input.signingRequired ? input.secret! : randomBytes(32).toString("base64url");
  if (input.signingRequired && input.scheme === undefined && secret.startsWith("whsec_")) {
    throw new Error("Choose the sending service: Stripe and Standard Webhooks use the same secret prefix.");
  }
  // The sender names its scheme: GitHub, Stripe and Linear sign their own
  // way. Shared secret prefixes cannot identify the sender; an unambiguous
  // non-prefixed secret without a choice uses Puffle's own signature scheme.
  const signatureScheme: AutomationWebhookSignatureScheme = !input.signingRequired ? "puffle-hmac"
    : input.scheme ?? "puffle-hmac";
  const endpoint = await setAutomationDefinitionWebhookSigning({
    orgId: caller.orgId, automationId: input.automationId, sealedSecret: seal(secret), signingRequired: input.signingRequired, signatureScheme
  }, directAutomationAdapters, async ({ orgId, owner: candidate }) => {
    if (orgId !== caller.orgId || candidate.principalId !== owner.principalId || candidate.clerkOrganizationId !== owner.clerkOrganizationId) {
      throw new Error("agent owner authorization changed");
    }
  });
  if (endpoint === null) return null;
  try {
    await publishAutomationWebhookRoute({
      publicRouteId: endpoint.publicRouteId, tenantId: endpoint.orgId, automationId: endpoint.automationId,
      endpointId: endpoint.endpointId, generation: endpoint.generation
    });
  } catch {
    throw new AutomationWebhookPublicationError();
  }
  return endpoint;
}

const WEBHOOK_SECRET = /^[\x21-\x7e]{32,512}$/u;

export class AutomationWebhookPublicationError extends Error {
  constructor() { super("webhook_signing_publication_pending"); }
}

/**
 * Replaces who may edit a definition. Only the owner shares: editors can save
 * and toggle but never reach this path, and deleting a definition or its
 * grants stays with the owner. Editor ids are member principal ids; the
 * caller decides which are valid.
 */
export async function shareAutomationDefinitionForMember(
  caller: VerifiedAutomationMember,
  input: { automationId: string; editors: string[]; orgWide: boolean },
  dependencies: DirectAutomationDefinitionDependencies = defaultDependencies
): Promise<AutomationDefinition> {
  const owner = { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId };
  const existing = await dependencies.getDefinition?.(caller.orgId, input.automationId) ?? null;
  if (existing === null) throw new Error("agent definition not found");
  if (!automationDefinitionOwnedBy(existing, owner)) {
    throw new AutomationDefinitionOwnershipError("share");
  }
  const editors = [...new Set(input.editors.filter(editor => typeof editor === "string" && editor !== owner.principalId))];
  const saved = await dependencies.setSharing?.(caller.orgId, input.automationId, { editors, orgWide: input.orgWide === true }) ?? null;
  if (saved === null) throw new Error("agent definition not found");
  captureAutomationTelemetry({
    event: "automation_definition_changed",
    memberId: saved.owner.principalId,
    orgId: saved.orgId,
    automationId: saved.automationId,
    action: "updated",
    enabled: saved.enabled,
    triggerType: saved.trigger.type,
    triggerVersion: saved.trigger.version,
    destinationCount: saved.destinations.length
  });
  return saved;
}

export function listDirectAutomationDefinitionRuns(
  orgId: string,
  automationId: string,
  options: { limit: number; before?: { createdAt: string; runId: string } }
) {
  return listAutomationDefinitionRunPage(orgId, automationId, options);
}

/**
 * The definition a deleted agent's run is read under: the sharing the agent
 * had when it was deleted, never the sharing the run copied when it started.
 * A run of an agent deleted before that was recorded is owner-only.
 */
export function deletedAgentRunDefinition(run: AutomationDefinitionRun): AutomationDefinitionRun["definition"] {
  return { ...run.definition, sharing: run.deletedAgentSharing ?? { editors: [], orgWide: false } };
}

export function getDirectAutomationDefinitionRun(orgId: string, runId: string) {
  return getAutomationDefinitionRun(orgId, runId);
}

/**
 * Whether a stored trigger matches a resubmitted trigger input after both go
 * through the same normalization. An unchanged trigger keeps its pending
 * scheduled occurrence on save.
 */
export function storedTriggerMatchesInput(existingTrigger: unknown, inputTrigger: unknown): boolean {
  // A stored trigger whose kind no longer exists never matches, but it must
  // not fail an edit that swaps it for a supported one.
  try {
    directAutomationTriggerInput.parse(existingTrigger);
  } catch {
    return false;
  }
  return JSON.stringify(directAutomationTriggerInput.parse(existingTrigger))
    === JSON.stringify(directAutomationTriggerInput.parse(directAutomationAdapters.validateTrigger(directAutomationTriggerInput.parse(inputTrigger))));
}

function nativeSlackRouting(destinations: DirectAutomationDefinitionInput["destinations"]): string {
  return JSON.stringify(destinations.flatMap(destination => {
    if (destination.type !== "slack" || !destination.config || typeof destination.config !== "object") return [];
    const config = destination.config as { workspace?: string; target?: string; threadTs?: string };
    if (!config.workspace) return [];
    return [JSON.stringify([destination.version, config.workspace, config.target, config.threadTs ?? null])];
  }).sort());
}

export async function saveAutomationDefinitionForMember(
  caller: VerifiedAutomationMember,
  input: DirectAutomationDefinitionAuthoringInput,
  dependencies: DirectAutomationDefinitionDependencies = defaultDependencies
): Promise<SavedDirectAutomationDefinition> {
  const callerOwner = { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId };
  const existing = input.automationId === undefined ? null
    : await dependencies.getDefinition?.(caller.orgId, input.automationId) ?? null;
  if (existing !== null && !automationDefinitionEditableBy(existing, callerOwner)) {
    throw new AutomationDefinitionOwnershipError();
  }
  if (input.githubTargets !== undefined && input.connectionTargets !== undefined) throw new Error("Use connectionTargets, not both target formats.");
  if ((input.githubTargets !== undefined || input.connectionTargets !== undefined) && existing !== null && !automationDefinitionOwnedBy(existing, callerOwner)) {
    throw new AutomationDefinitionOwnershipError();
  }
  let connectionTargets: AutomationConnectionTarget[] | undefined;
  if (input.connectionTargets !== undefined) {
    try {
      const selections = automationConnectionTargetSelectionsInput.parse(input.connectionTargets);
      connectionTargets = validateAutomationConnectionTargets(await dependencies.resolveConnectionTargets?.(caller, selections,
        automationConnectionTargets(existing ?? {})) ?? selections);
    } catch { throw new ConnectionTargetsNotSavedError(); }
  }
  // An editor saves under the stored owner: ownership never moves through a
  // save, and the automation keeps running under its owner's identity.
  const owner = existing !== null && !automationDefinitionOwnedBy(existing, callerOwner)
    ? existing.owner
    : callerOwner;
  const selectedTrigger = directAutomationTriggerInput.parse(input.trigger);
  const trigger = directAutomationTriggerInput.parse(directAutomationAdapters.validateTrigger(selectedTrigger));
  // A resubmit that keeps the trigger keeps the pending occurrence. Deciding
  // here uses the same `existing` read the save itself uses, so the caller
  // never bases preserveSchedule on an older copy of the definition.
  // A drive trigger only means anything while the agent's owner can still
  // reach that drive: the run acts as them, so a drive they were never given
  // would queue occurrences that always refuse.
  if (trigger.type === "drive" && !(await (dependencies.memberCanReachDrive?.(caller.orgId, owner.principalId, trigger.config.driveId) ?? Promise.resolve(false)))) {
    throw new Error("That drive is not shared with this agent's owner.");
  }
  const preserveSchedule = input.preserveSchedule
    ?? (existing !== null && storedTriggerMatchesInput(existing.trigger, input.trigger));
  let destinations = input.destinations.map(destination => directAutomationAdapters.validateDestination(destination));
  const retainedWebhookCredentials = (definition: AutomationDefinition | null) => {
    for (const destination of input.destinations) {
      if (destination.type !== "webhook") continue;
      const config = destination.config as { sealedUrl?: unknown; sealedSecret?: unknown } | null;
      const stored = definition?.destinations.find(candidate => candidate.destinationId === destination.destinationId && candidate.type === "webhook")?.config as typeof config;
      if ((config?.sealedUrl !== undefined && config.sealedUrl !== stored?.sealedUrl)
        || (config?.sealedSecret !== undefined && config.sealedSecret !== stored?.sealedSecret)) {
        throw new Error("Saved webhook credentials can only be retained on their original agent and destination. Enter a replacement in Settings.");
      }
    }
  };
  retainedWebhookCredentials(existing);
  const standingInstructions = boundedText(input.standingInstructions, "Standing instructions", AUTOMATION_ACTION_LIMIT);
  const description = input.description === undefined ? existing?.description ?? (existing === null
    ? (input.name.trim() || standingInstructions.trim() || "General assistant").slice(0, 160) : undefined)
    : boundedText(input.description, "Agent job", 160, true);
  const generateName = existing === null && !input.name.trim() && Boolean(description);
  const name = boundedText(generateName ? "Flint" : input.name, "Name", AUTOMATION_NAME_LIMIT, true);
  const titleGuidance = boundedText(input.titleGuidance, "Title guidance", 256);
  const memory = boundedText(input.memory, "Memory", 256);
  const model = boundedText(input.model, "Model", 256, true);
  const byokProvider = isByokModelChoice(model) ? model.split(":")[1] as ByokProvider : undefined;
  // Anything offered by name on a saved definition has to resolve at run
  // time: an offered lane, a personal Codex choice, or the managed default.
  // A managed model without a picker lane is internal-only, so it cannot be
  // newly selected here even though it stays served for saved choices.
  let modelSelectable = model === "organization-default" ||
    isOfferedPuffleModel(model);
  if (isPersonalCodexModelChoice(model)) {
    // An unavailable account must not prevent editing an existing definition.
    modelSelectable = existing?.model === model || await (dependencies.ownerCodexIsLinked ?? automationCodexIsLinked)(caller.orgId, owner);
    if (!modelSelectable) throw new Error("Personal Codex is unavailable for this agent's owner. Activate Codex, select another Codex account in Models, or choose High.");
  }
  if (!modelSelectable) {
    // An update may keep the model the definition already runs on, checked
    // first so resubmitting a stored BYOK or internal id needs no key lookup.
    if (existing?.model === model) {
      modelSelectable = true;
    } else if (isPersonalClaudeModelChoice(model)) {
      modelSelectable = await dependencies.ownerClaudeIsLinked?.(owner.principalId, caller.orgId) ?? false;
    } else if (byokProvider !== undefined) {
      // A BYOK id is selectable only when the owner holds that provider's key.
      const providers = await dependencies.memberByokProviders?.(owner.principalId) ?? [];
      modelSelectable = providers.includes(byokProvider);
    } else if (isInternalPuffleModel(model)) {
      // A staff-only model is selectable only while the owner has internal access.
      modelSelectable = await dependencies.memberInternalAccess?.(owner.principalId) ?? false;
    }
  }
  if (!modelSelectable) throw new Error("the selected agent model is not available");
  const intendedEnabled = input.enabled ?? true;
  const destinationValidationRequired = existing === null || (!existing.enabled && intendedEnabled)
    || nativeSlackRouting(existing.destinations) !== nativeSlackRouting(destinations);
  if (destinationValidationRequired) {
    const names = await (dependencies.validateNativeSlackDestinations ?? validateNativeSlackDestinations)(caller.orgId, destinations);
    // A channel saved by ID keeps the name Slack showed for it, so receipts
    // and run history say #name rather than an ID nobody recognizes. Named
    // before the requirements hash below, which covers the destinations.
    destinations = destinations.map(destination => {
      const config = destination.config as { workspace?: unknown; target?: unknown; channelName?: unknown };
      if (destination.type !== "slack" || typeof config.workspace !== "string" || typeof config.target !== "string" || config.channelName !== undefined) return destination;
      const name = names?.get(nativeSlackDestinationKey(config.workspace, config.target));
      return name === undefined ? destination : { ...destination, config: { ...config, channelName: name } };
    });
  }
  const readinessInput = { orgId: caller.orgId, owner, name, standingInstructions, titleGuidance, memory, trigger, destinations };
  const definitionHash = automationAppRequirementsDefinitionHash(readinessInput);
  // A list naming a retired Google connector holds tool names the managed
  // connector does not have, so it is checked again rather than reused.
  const savedRequirements = existing?.appRequirements?.apps.some(app => retiredGoogleIntegration(app.integration))
    ? null : existing?.appRequirements ?? null;
  let appRequirements = savedRequirements?.definitionHash === definitionHash ? savedRequirements : null;
  // Schedule timing never changes which Plugins a task needs, so moving a
  // schedule keeps the saved list. It is still verified below, without a model.
  if (appRequirements === null && savedRequirements !== null && existing?.trigger.type === "schedule"
    && trigger.type === "schedule"
    && savedRequirements.definitionHash === automationAppRequirementsDefinitionHash({ ...readinessInput, trigger: existing.trigger })) {
    appRequirements = { ...savedRequirements, definitionHash };
  }
  const existingWebhook = trigger.type === "webhook" && input.automationId !== undefined
    ? await dependencies.getWebhookEndpoint?.(caller.orgId, input.automationId)
    : null;
  // A newly reachable route is published in the control plane after the tenant
  // write. Hold the definition disabled until that publication succeeds.
  const holdWebhookDisabled = trigger.type === "webhook" && intendedEnabled && existingWebhook === null;
  const updatedScheduleAt = input.automationId !== undefined && !preserveSchedule && trigger.type === "schedule"
    ? normalizeScheduleStart(trigger, dependencies.now?.() ?? new Date())
    : undefined;
  const savedInput = {
    orgId: caller.orgId,
    ...(input.automationId === undefined ? {} : { automationId: input.automationId }),
    name,
    ...(description === undefined ? {} : { description }),
    owner,
    standingInstructions,
    ...(input.githubTargets === undefined ? {} : { githubTargets: validateAutomationGitHubTargets(input.githubTargets) }),
    ...(connectionTargets === undefined ? {} : { connectionTargets }),
    trigger,
    destinations,
    model,
    titleGuidance,
    memory,
    appRequirements,
    ...(updatedScheduleAt === undefined ? {} : { nextScheduleAt: updatedScheduleAt }),
    ...(holdWebhookDisabled ? { enabled: false } : input.enabled === undefined ? {} : { enabled: input.enabled })
  };
  const authorizeOwner: AutomationDefinitionOwnerAuthorizer = async ({ orgId, owner: candidate }) => {
    if (orgId !== caller.orgId || candidate.principalId !== owner.principalId || candidate.clerkOrganizationId !== owner.clerkOrganizationId) {
      throw new Error("agent owner authorization changed");
    }
  };
  // The edit check at read time can go stale before the write; the store
  // re-checks it against the row it locked, so a revocation racing the save
  // cannot slip through.
  const authorizeExisting = async (locked: AutomationDefinition) => {
    if (!automationDefinitionEditableBy(locked, callerOwner)) {
      throw new AutomationDefinitionOwnershipError();
    }
    retainedWebhookCredentials(locked);
    if ((input.githubTargets !== undefined || input.connectionTargets !== undefined) && !automationDefinitionOwnedBy(locked, callerOwner)) throw new AutomationDefinitionOwnershipError();
    if (input.expectedUpdatedAt !== undefined && locked.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
      throw new AutomationDefinitionStaleError();
    }
    if (existing !== null && (locked.enabled !== existing.enabled
        || nativeSlackRouting(locked.destinations) !== nativeSlackRouting(existing.destinations))) {
      throw new Error("the agent changed while the correction was saving; try again");
    }
    // The auto-preserve read can still go stale between this read and the
    // store's lock. When the locked row's trigger moved, refuse to write a
    // stale schedule rather than silently preserve or postpone a run.
    if (input.preserveSchedule === undefined && existing !== null
        && !storedTriggerMatchesInput(locked.trigger, existing.trigger)) {
      throw new Error("the agent changed while the correction was saving; try again");
    }
  };
  let saved = input.automationId !== undefined && dependencies.update
    ? await dependencies.update(savedInput as AutomationDefinitionInput & { automationId: string }, directAutomationAdapters, authorizeOwner, authorizeExisting,
      { retiredIntegrations: RETIRED_GOOGLE_INTEGRATIONS })
    : await dependencies.save(savedInput, directAutomationAdapters, authorizeOwner, { generateName });
  let webhookEndpoint = existingWebhook ?? undefined;
  let webhookEndpointCreated = false;
  if (holdWebhookDisabled && saved.trigger.type === "webhook" && saved.trigger.version === 1 && dependencies.registerWebhook) {
    webhookEndpoint = await dependencies.registerWebhook({ definition: saved, authorizeOwner });
    webhookEndpointCreated = true;
    if (!dependencies.update) throw new Error("direct webhook activation is unavailable");
    // This enables the save just authorized above; re-checking the grant here
    // could strand a published route on a disabled automation.
    const { githubTargets, ...activation } = saved;
    saved = await dependencies.update({ ...activation,
      ...(saved.connectionTargets === undefined && githubTargets !== undefined ? { githubTargets } : {}), enabled: true }, directAutomationAdapters, authorizeOwner);
  }
  if (saved.enabled && saved.trigger.type === "webhook" && saved.trigger.version === 1 && webhookEndpoint === undefined) {
    webhookEndpoint = await dependencies.getWebhookEndpoint?.(saved.orgId, saved.automationId) ?? undefined;
    if (webhookEndpoint === undefined && dependencies.registerWebhook) {
      webhookEndpoint = await dependencies.registerWebhook({ definition: saved, authorizeOwner });
      webhookEndpointCreated = true;
    }
  }
  if (input.automationId === undefined && saved.enabled && saved.trigger.type === "schedule" && dependencies.initializeSchedule) {
    await dependencies.initializeSchedule({
      orgId: saved.orgId,
      automationId: saved.automationId,
      nextFireAt: normalizeScheduleStart(directAutomationTriggerInput.parse(saved.trigger), dependencies.now?.() ?? new Date())
    });
  }
  captureAutomationTelemetry({
    event: "automation_definition_changed",
    memberId: saved.owner.principalId,
    orgId: saved.orgId,
    automationId: saved.automationId,
    action: input.automationId === undefined ? "created" : "updated",
    enabled: saved.enabled,
    triggerType: saved.trigger.type,
    triggerVersion: saved.trigger.version,
    destinationCount: saved.destinations.length
  });
  return webhookEndpoint
    ? {
      ...saved,
      webhookEndpoint: projectSavedWebhookEndpoint(webhookEndpoint),
      ...(webhookEndpointCreated ? { webhookEndpointCreated: true as const } : {})
    }
    : saved;
}

function normalizeScheduleStart(trigger: NormalizedDirectAutomationTrigger, now: Date): Date {
  if (trigger.type !== "schedule") throw new Error("agent trigger is not a schedule");
  return trigger.version === 1
    ? nextAutomationOccurrence(trigger.config.cron, trigger.config.timezone, now)
    : firstAutomationIntervalOccurrence(trigger.config.time, trigger.config.timezone, now);
}

/** Public destination references contain no credential material. */
export function agentDestinationReferences(destinations: AutomationDefinition["destinations"]) {
  return destinations.map(destination => destination.type !== "webhook" ? destination : {
    destinationId: destination.destinationId, type: destination.type, version: destination.version,
    config: { host: (destination.config as { host?: string }).host, format: (destination.config as { format?: string }).format }
  });
}

/**
 * What an agent edit proposal shows as "before": the saved values for exactly
 * the fields it would change, so the member reviews a diff, not a description.
 */
export function agentEditSnapshot(
  existing: AutomationDefinition,
  fields: readonly string[]
): Record<string, unknown> {
  const current: Record<string, unknown> = {
    name: existing.name,
    description: existing.description ?? "",
    standingInstructions: existing.standingInstructions,
    trigger: existing.trigger,
    destinations: agentDestinationReferences(existing.destinations),
    model: existing.model,
    titleGuidance: existing.titleGuidance,
    memory: existing.memory
  };
  return Object.fromEntries(fields.filter(field => field in current).map(field => [field, current[field]]));
}

export function modelEditedDestinations(existing: Pick<AutomationDefinition, "destinations">, proposed: DirectAutomationDefinitionInput["destinations"] | undefined) {
  if (proposed === undefined) return existing.destinations;
  const retained = existing.destinations.filter(destination => destination.type === "webhook");
  for (const destination of proposed) {
    const config = destination.config as Record<string, unknown> | null;
    if (destination.type === "webhook") {
      if (config?.url !== undefined || config?.secret !== undefined) {
        throw new Error("Webhook URLs and secrets must be configured in Settings, not an agent proposal.");
      }
      const saved = retained.find(saved => saved.destinationId === destination.destinationId);
      const stored = saved?.config as Record<string, unknown> | undefined;
      if (!saved || saved.version !== destination.version || !config || typeof config.host !== "string"
        || config.host !== stored?.host || config.format !== stored?.format
        || Object.keys(config).some(key => key !== "host" && key !== "format")) {
        throw new Error("Existing webhook destinations can only be changed in Settings.");
      }
    } else if (retained.some(saved => saved.destinationId === destination.destinationId)) {
      throw new Error("Existing webhook destinations can only be changed in Settings.");
    }
  }
  return [...retained, ...proposed.filter(destination => destination.type !== "webhook")];
}

/**
 * Applies an approved agent edit through the same save as every other edit, so
 * ownership, sharing, trigger, destination, model and app-readiness checks all
 * run. `enabled` is never part of an edit and keeps its saved value. The
 * version is checked against the row the store locks for the write, so an edit
 * that lands between the caller's read and the save is refused, not undone.
 */
export async function applyAgentEditChanges(
  caller: VerifiedAutomationMember,
  existing: AutomationDefinition,
  changes: Record<string, unknown>,
  expectedUpdatedAt: Date,
  dependencies?: DirectAutomationDefinitionDependencies
): Promise<SavedDirectAutomationDefinition> {
  const text = (field: string, fallback: string): string => {
    const value = changes[field];
    if (value === undefined) return fallback;
    if (typeof value !== "string") throw new Error(`proposed ${field} is not text`);
    return value;
  };
  return saveAutomationDefinitionForMember(caller, {
    automationId: existing.automationId,
    expectedUpdatedAt,
    preserveSchedule: changes.trigger === undefined,
    name: text("name", existing.name),
    ...(changes.description === undefined && existing.description === undefined ? {} : {
      description: text("description", existing.description ?? "")
    }),
    standingInstructions: text("standingInstructions", existing.standingInstructions),
    trigger: webhookTriggerWithWhen(changes.trigger ?? existing.trigger, webhookTriggerWhen(existing.trigger)),
    destinations: modelEditedDestinations(existing, changes.destinations as DirectAutomationDefinitionInput["destinations"] | undefined),
    model: text("model", existing.model),
    titleGuidance: text("titleGuidance", existing.titleGuidance),
    memory: text("memory", existing.memory),
    enabled: existing.enabled
  }, dependencies);
}

/**
 * Turns an agent on or off and changes nothing else. The rest of the
 * definition comes from the saved row, and the version check refuses the
 * write when another save landed after that read.
 */
export function setAutomationDefinitionEnabledForMember(
  caller: VerifiedAutomationMember,
  input: { automationId: string; enabled: boolean },
  dependencies: DirectAutomationDefinitionDependencies = defaultDependencies
): Promise<SavedDirectAutomationDefinition> {
  return saveStoredDefinitionWith(caller, input.automationId, { enabled: input.enabled }, dependencies);
}

/**
 * Renames an agent and changes nothing else. Unlike a full save, saved app
 * account choices and queued runs stay, because a name does not change what
 * the agent does. The edit check runs against the row the store locked.
 */
export async function renameAutomationDefinitionForMember(
  caller: VerifiedAutomationMember,
  input: { automationId: string; name: string },
  dependencies: DirectAutomationDefinitionDependencies = defaultDependencies
): Promise<SavedDirectAutomationDefinition> {
  const name = boundedText(input.name, "Name", AUTOMATION_NAME_LIMIT, true);
  if (!dependencies.rename) throw new Error("agent rename is unavailable");
  const callerOwner = { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId };
  const saved = await dependencies.rename({ orgId: caller.orgId, automationId: input.automationId, name }, directAutomationAdapters, async (locked) => {
    if (!automationDefinitionEditableBy(locked, callerOwner)) throw new AutomationDefinitionOwnershipError();
  });
  const webhookEndpoint = saved.trigger.type === "webhook"
    ? await dependencies.getWebhookEndpoint?.(saved.orgId, saved.automationId) ?? undefined
    : undefined;
  return webhookEndpoint ? { ...saved, webhookEndpoint: projectSavedWebhookEndpoint(webhookEndpoint) } : saved;
}

export type AgentAvatarChange = { avatarTone?: AgentAvatarTone; avatarShape?: AgentAvatarShape };

export async function setAutomationDefinitionAvatarForMember(
  caller: VerifiedAutomationMember,
  input: { automationId: string } & AgentAvatarChange,
  dependencies: DirectAutomationDefinitionDependencies = defaultDependencies
): Promise<SavedDirectAutomationDefinition> {
  if (!dependencies.setAvatar) throw new Error("agent look change is unavailable");
  const callerOwner = { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId };
  const saved = await dependencies.setAvatar({ orgId: caller.orgId, automationId: input.automationId,
    ...(input.avatarTone === undefined ? {} : { avatarTone: input.avatarTone }),
    ...(input.avatarShape === undefined ? {} : { avatarShape: input.avatarShape }) }, directAutomationAdapters, async (locked) => {
    if (!automationDefinitionEditableBy(locked, callerOwner)) throw new AutomationDefinitionOwnershipError();
  });
  const webhookEndpoint = saved.trigger.type === "webhook"
    ? await dependencies.getWebhookEndpoint?.(saved.orgId, saved.automationId) ?? undefined
    : undefined;
  return webhookEndpoint ? { ...saved, webhookEndpoint: projectSavedWebhookEndpoint(webhookEndpoint) } : saved;
}

async function saveStoredDefinitionWith(
  caller: VerifiedAutomationMember,
  automationId: string,
  change: { enabled: boolean },
  dependencies: DirectAutomationDefinitionDependencies
): Promise<SavedDirectAutomationDefinition> {
  const existing = await dependencies.getDefinition?.(caller.orgId, automationId) ?? null;
  if (existing === null) throw new Error("agent definition not found");
  return saveAutomationDefinitionForMember(caller, {
    automationId: existing.automationId,
    expectedUpdatedAt: existing.updatedAt,
    preserveSchedule: true,
    name: existing.name,
    standingInstructions: existing.standingInstructions,
    trigger: webhookTriggerWithWhen(existing.trigger, webhookTriggerWhen(existing.trigger)),
    destinations: existing.destinations as DirectAutomationDefinitionInput["destinations"],
    model: existing.model,
    titleGuidance: existing.titleGuidance,
    memory: existing.memory,
    enabled: change.enabled
  }, dependencies);
}
