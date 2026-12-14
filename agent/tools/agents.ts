import { createAgentEditProposal, getAutomationDefinition, getAutomationDefinitionRun, listAutomationDefinitionRunPage, PERSONAL_BYOK_MODELS, PERSONAL_CODEX_MODELS, PUFFLE_MODEL_CATALOG, type PuffleModelCatalogEntry, refineAutomationDefinitionStandingInstructions } from "@puffle/memory";
import { defineTool } from "eve/tools";
import { agentEditConversation } from "../lib/agent-edit-conversation.ts";
import { presentSlackAgentEdit } from "../lib/slack-agent-edits.ts";
import { operationIdempotencyKey } from "../lib/operation-idempotency.ts";
import { never } from "eve/tools/approval";
import { z } from "zod";
import { AutomationDefinitionOwnershipError, AutomationDefinitionStaleError, ConnectionTargetsNotSavedError, agentEditSnapshot, automationDefinitionEditableBy, automationDefinitionOwnedBy, automationDefinitionVisibleTo, automationGitHubTargetsInput, automationConnectionTargetSelectionsInput, deleteDirectAutomationDefinition, deletedAgentRunDefinition, directAutomationAdapters, directAutomationTriggerInput, listDirectAutomationDefinitions, saveAutomationDefinitionForMember, modelEditedDestinations, agentDestinationReferences, PLAIN_RUNS_WHEN_MESSAGE, plainRunsWhen, puffleRunsWhen, webhookTriggerWhen, webhookTriggerWithWhen } from "../lib/automation-definition-authoring.ts";
import { runHumanWorkspaceControl } from "../lib/workspace-management.ts";
import { memberId, withOrgScope, withVerifiedAutomationMemberScope, type OrgCaller, type OrgScopedContext } from "../lib/org.ts";
import { authorizeAutomationMemberOrganization, authorizeAutomationOwner, isAutomationPrincipal } from "../lib/automation-run-auth.ts";
import { directAutomationRefinementIdentity, directAutomationSessionIdentity } from "../lib/automation-definition-refinement.ts";
import { AUTOMATION_ACTION_LIMIT, AUTOMATION_NAME_LIMIT } from "../lib/system-catalog.ts";
import { agentWebhookSetupInput, createAgentCreationReceipt } from "../lib/agent-creation-receipt.ts";
import { NativeSlackDestinationValidationError } from "../lib/native-slack-destination-validation.ts";

// Credential-bearing webhook URLs are entered only in the authenticated
// settings form, never through a model call or a stored proposal.
const directDestination = z.object({ destinationId: z.string(), type: z.enum(["slack", "email"]), version: z.literal(1), config: z.unknown() }).strict();
const automationModels = [
  "organization-default",
  ...PERSONAL_CODEX_MODELS.map(({ id }) => id),
  ...(PUFFLE_MODEL_CATALOG as readonly PuffleModelCatalogEntry[]).filter((entry) => entry.tier !== undefined).map(({ id }) => id)
] as const;
const automationModel = z.enum(automationModels).describe("Stable model choice from the live Models capability or workspace info, never its display label.");
const updateableAutomationModel = z.enum([...automationModels, ...PERSONAL_BYOK_MODELS.map(({ id }) => id), ...(PUFFLE_MODEL_CATALOG as readonly PuffleModelCatalogEntry[]).filter((entry) => entry.tier === undefined).map(({ id }) => id)]).describe("An offered lane, or the id the definition already runs on so an edit can resubmit it unchanged; the save still rejects switching to an internal-only model.");

const agentId = z.string().uuid();
// A link trigger Puffle writes says what starts the agent in plain words; one
// that names the delivery instead ("a signup webhook") is sent back to reword.
const puffleTrigger = directAutomationTriggerInput.superRefine((trigger, ctx) => {
  if (trigger.type === "webhook" && trigger.config.when !== undefined && !plainRunsWhen(trigger.config.when)) {
    ctx.addIssue({ code: "custom", path: ["config", "when"], message: PLAIN_RUNS_WHEN_MESSAGE });
  }
});
const agentName = z.string().trim().min(1).max(AUTOMATION_NAME_LIMIT).describe("On creation, omit name unless the person explicitly supplied the exact name. The runtime chooses a short job-related name, such as Radar, Quill, Scout, or Rook. A request to choose a name is not a supplied name. On updates, include name only for a requested rename.");
const agentJob = z.string().trim().min(1).max(160).describe("A short, specific label for the agent's job, shown beside its name.");
const titleGuidance = z.string().trim().max(256);
const memoryGuidance = z.string().trim().max(256).describe("Brief memory guidance for future runs, at most 256 characters. Detailed task instructions belong in standingInstructions.");
const standingInstructions = z.string().trim().max(AUTOMATION_ACTION_LIMIT).describe(
  "Standing instructions describe provider work and canonical result content only. Include the actual source/template content and confirmed rules, or a verified durable source future runs can read. Future runs do not inherit this authoring chat: references such as 'the supplied signature' or 'the earlier answer' lose required content unless it is saved here or in that durable source. Configured destination delivery belongs only in `destinations`; never instruct the agent to search for, connect, send, post, or call a configured destination."
);

const createInput = z.object({
  mode: z.literal("create").describe("Create and immediately enable one agent only after every required setting is answered, explicit in the request, or covered by a stated default. Derive technical boilerplate such as model, memory, and titleGuidance. Supply a job description and let the runtime choose the name unless the person supplied one."),
  agentId: agentId.optional(),
  name: agentName.optional().describe("Only set this when the person explicitly chose a name. Otherwise omit it: Puffle assigns a short, distinctive name related to the job, unique in the workspace. A directory task title is the job, not an explicitly chosen name."),
  description: agentJob.optional(),
  standingInstructions,
  githubTargets: automationGitHubTargetsInput.optional().describe("Legacy GitHub target format. Prefer connectionTargets; never guess provider IDs."),
  connectionTargets: automationConnectionTargetSelectionsInput.optional().describe("Owner-confirmed shared connection, connector resource from targetResources, and exact locator. Runtime resolves omitted provider IDs. Never guess identity or change unfinished actions."),
  trigger: puffleTrigger,
  destinations: z.array(directDestination),
  model: automationModel,
  titleGuidance,
  memory: memoryGuidance,
  webhookSetup: agentWebhookSetupInput.optional().describe("Required only for webhook triggers. Provider-neutral instructions and non-secret field values the person needs to configure the sending service after creation. The authenticated console loads the webhook URL separately."),
  runsWhen: puffleRunsWhen.optional().describe("Required only for webhook triggers. What happens that starts this agent, said the way the person would say it, finishing the sentence \"Runs when …\": the event in the sending service that webhookSetup sets up, such as \"someone signs up for our product\", \"a Granola standup note is ready\" or \"a Linear issue is created or updated\". Describe the event, never how it is delivered: no webhooks, links, URLs, endpoints, APIs, payloads, JSON or triggers.")
}).strict().superRefine((input, ctx) => {
  if (input.trigger.type === "webhook" && input.webhookSetup === undefined) {
    ctx.addIssue({ code: "custom", path: ["webhookSetup"], message: "Webhook agents require complete setup instructions" });
  }
  if (input.trigger.type !== "webhook" && input.webhookSetup !== undefined) {
    ctx.addIssue({ code: "custom", path: ["webhookSetup"], message: "Only webhook agents use webhook setup instructions" });
  }
  if (input.trigger.type === "webhook" && input.runsWhen === undefined) {
    ctx.addIssue({ code: "custom", path: ["runsWhen"], message: "Webhook agents must say what starts them" });
  }
  if (input.trigger.type !== "webhook" && input.runsWhen !== undefined) {
    ctx.addIssue({ code: "custom", path: ["runsWhen"], message: "Only webhook agents say what starts them" });
  }
});

const updateInput = z.object({
  mode: z.literal("update").describe("Apply confirmed changes to this chat's parent agent. When its owner confirms a target or replacement connection, save connectionTargets; a chat read alone does not repair scheduled runs. The parent agent id is never an input."),
  name: agentName.optional(),
  description: agentJob.optional(),
  standingInstructions: standingInstructions.optional(),
  githubTargets: z.array(automationGitHubTargetsInput.element.partial({ repositoryId: true, ownerId: true })).min(1).max(30).optional().describe("Legacy GitHub target format. Prefer connectionTargets. Runtime resolves omitted IDs; include retained targets unchanged."),
  connectionTargets: automationConnectionTargetSelectionsInput.optional().describe("Owner-confirmed shared connection, connector-defined resource kind, and exact locator. The connector resolves provider IDs; never ask the person for IDs. Include retained targets unchanged with their saved identity. Omit to preserve; do not combine with legacy githubTargets."),
  trigger: puffleTrigger.optional(),
  destinations: z.array(directDestination).optional(),
  model: updateableAutomationModel.optional(),
  titleGuidance: titleGuidance.optional(),
  memory: memoryGuidance.optional(),
  enabled: z.boolean().optional()
}).strict().refine(
  ({ mode: _mode, ...changes }) => Object.values(changes).some(value => value !== undefined),
  "Choose at least one agent setting to change"
);

const manageInput = z.object({
  ...updateInput.shape,
  mode: z.literal("manage").describe("Apply an explicitly requested change to an existing agent owned by the speaking person, from an ordinary chat. get first; pass its updatedAt as expectedUpdatedAt. Change only the requested fields. enabled false pauses future occurrences; true enables after normal readiness checks. This does not cancel a run already in flight, transfer ownership, or grant Plugin permissions."),
  agentId,
  expectedUpdatedAt: z.string().datetime()
}).strict().refine(({ mode: _mode, agentId: _agentId, expectedUpdatedAt: _version, ...changes }) => Object.values(changes).some(value => value !== undefined), "Choose at least one agent setting to change");

const proposeUpdateInput = z.object({
  mode: z.literal("propose_update").describe("Only while answering a named @ mention of this agent: propose changes to this agent's own saved settings. Nothing changes until it is applied in the chat, so say plainly what it is waiting for, as the result's status says: the person who asked applies it, or, when they cannot edit this agent, they request the owner's approval there. Read `get` for this agent's current values first. Include only the settings that change. It cannot enable, disable, share, transfer or delete the agent."),
  summary: z.string().trim().min(1).max(300).describe("One plain sentence naming what the proposal changes."),
  name: agentName.optional(),
  description: agentJob.optional(),
  standingInstructions: standingInstructions.optional(),
  trigger: puffleTrigger.optional(),
  destinations: z.array(directDestination).optional(),
  model: updateableAutomationModel.optional(),
  titleGuidance: titleGuidance.optional(),
  memory: memoryGuidance.optional()
}).strict().refine(
  ({ mode: _mode, summary: _summary, ...changes }) => Object.values(changes).some(value => value !== undefined),
  "Choose at least one agent setting to change"
);

const inputSchema = z.discriminatedUnion("mode", [
  manageInput,
  z.object({
    mode: z.literal("list").describe("List existing agents only when the person asks to inspect, manage, reuse, or deduplicate them. Never use this mode while authoring new recurring work.")
  }).strict(),
  z.object({
    mode: z.literal("get").describe("Inspect one existing agent only when the person asks about it. Never use this mode while authoring new recurring work."),
    agentId
  }).strict(),
  z.object({
    mode: z.literal("runs").describe("List run history only when the person asks about an existing agent's status, health, or history. Never use this mode while authoring new recurring work."),
    agentId,
    cursor: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(100).optional()
  }).strict(),
  z.object({
    mode: z.literal("run_get").describe("Inspect one run only when the person asks about an existing agent's status, health, or history. Never use this mode while authoring new recurring work."),
    agentId,
    runId: z.string().uuid()
  }).strict(),
  createInput,
  z.object({
    mode: z.literal("browser_recovery").describe("Only at the owner's request: use continue to check interrupted browser work with the existing sign-in, then finish it after verification. Omit failureToken to recover the current hold; the runtime resolves its private state. Use the same requestId when retrying an uncertain request. Open and confirm are legacy sign-in recovery. Never use during an unattended run."),
    agentId,
    failureToken: z.string().uuid().optional(),
    action: z.enum(["open", "confirm", "continue"]),
    requestId: z.string().uuid().optional(),
    confirmBrowserAccount: z.literal(true).optional(),
    confirmedOrigin: z.string().min(1).max(300).optional().describe("Only after originConfirmationRequired: the owner must explicitly confirm that exact returned website and account. Never infer confirmation from a redirect.")
  }).strict().refine(input => input.action !== "confirm" || input.confirmBrowserAccount === true, "The owner must confirm the intended website account")
    .refine(input => input.action === "continue" || input.failureToken !== undefined, "Legacy sign-in recovery requires its failure token"),
  updateInput,
  proposeUpdateInput,
  z.object({
    mode: z.literal("refine_instructions").describe("For the active direct agent run only, replace future standing instructions after learning a durable improvement. This cannot change triggers, destinations, ownership, model, or enabled state."),
    standingInstructions
  }).strict(),
  z.object({
    mode: z.literal("delete").describe("Delete the current agent definition and stop future occurrences. Retained historical runs remain readable."),
    agentId
  }).strict()
]);

type AutomationMode = z.infer<typeof inputSchema>["mode"];

function nativeSlackSaveFailure(cause: unknown) {
  if (!(cause instanceof NativeSlackDestinationValidationError)) throw cause;
  return { ok: false, saved: false, code: cause.code, message: cause.message, retryable: cause.retryable };
}

class GitHubTargetsNotSavedError extends Error {}

async function verifiedTargetChanges(caller: OrgCaller, changes: Pick<z.infer<typeof updateInput>, "githubTargets" | "connectionTargets">,
  existing: Pick<NonNullable<Awaited<ReturnType<typeof getAutomationDefinition>>>, "githubTargets" | "connectionTargets">) {
  if (changes.connectionTargets === undefined) return changes.githubTargets === undefined ? {}
    : { githubTargets: await verifiedGitHubTargets(caller, changes.githubTargets, existing.githubTargets) };
  if (changes.githubTargets !== undefined) throw new ConnectionTargetsNotSavedError();
  return { connectionTargets: changes.connectionTargets };
}

async function verifiedGitHubTargets(caller: OrgCaller, selections: NonNullable<z.infer<typeof updateInput>["githubTargets"]>,
  existing: Parameters<typeof import("../lib/automation-dependencies.ts").resolveAutomationGitHubTargets>[2]) {
  try {
    const { resolveAutomationGitHubTargets } = await import("../lib/automation-dependencies.ts");
    return await resolveAutomationGitHubTargets(caller, selections, existing);
  } catch {
    throw new GitHubTargetsNotSavedError();
  }
}

function agentSaveFailure(cause: unknown) {
  if (cause instanceof ConnectionTargetsNotSavedError) return { ok: false, saved: false, error: "connection_target_unverified",
    instruction: "The connector could not verify the selected target. Nothing was saved or repaired. Check the exact shared connection, supported resource and existing Plugin permissions. Do not claim recovery from a chat read." };
  if (cause instanceof GitHubTargetsNotSavedError) return { ok: false, saved: false, error: "github_target_unverified",
    instruction: "The selected GitHub target could not be verified. Nothing was saved and the scheduled agent is not repaired. Check the exact shared connection, repository and its existing Plugin permissions; do not claim recovery from a chat read." };
  if (cause instanceof AutomationDefinitionStaleError) return { ok: false, saved: false, error: "agent_changed",
    instruction: "Read get again; a concurrent edit was not overwritten. The target was not saved." };
  return nativeSlackSaveFailure(cause);
}

function targetSaveReceipt(targets: z.infer<typeof updateInput>["githubTargets"], connections: z.infer<typeof updateInput>["connectionTargets"]) {
  return connections !== undefined ? { connectionTargetsSaved: true, unattendedRunVerified: false }
    : targets === undefined ? {} : { githubTargetsSaved: true, unattendedRunVerified: false };
}

/**
 * The agent lifecycle, from one tool. An agent is private to its owner until they
 * share it. Human inspection and management take a verified member through
 * `withVerifiedAutomationMemberScope`. An active automation can also read its
 * own settings, with its run lease and owner's membership revalidated.
 *
 * Refinement and deletion are scoped to an existing automation or direct run,
 * so their policy is evaluated per mode rather than for the whole tool.
 */
const NEVER_APPROVED: ReadonlySet<AutomationMode> = new Set<AutomationMode>([
  "refine_instructions",
  "delete"
]);

const neverApproval = never();

export function projectAgentDefinition(definition: NonNullable<Awaited<ReturnType<typeof getAutomationDefinition>>> & { webhookEndpoint?: unknown; webhookEndpointCreated?: unknown }) {
  const { orgId: _orgId, owner: _owner, automationId, health: sourceHealth, webhookEndpoint: _privateEndpoint, webhookEndpointCreated: _endpointCreated, ...agent } = definition;
  const health = sourceHealth === undefined ? undefined : (({ browserSession: _privateBrowserSession, ...visibleHealth }) => visibleHealth)(sourceHealth);
  return {
    ...agent,
    destinations: agentDestinationReferences(definition.destinations),
    ...(health === undefined ? {} : { health }),
    agentId: automationId,
    createdAt: definition.createdAt.toISOString(),
    updatedAt: definition.updatedAt.toISOString(),
    ...(definition.nextScheduleAt === undefined ? {} : { nextScheduleAt: definition.nextScheduleAt.toISOString() })
  };
}

export function projectAutomationDefinitionRun(run: Awaited<ReturnType<typeof getAutomationDefinitionRun>>) {
  if (run === null) return null;
  return {
    orgId: run.orgId,
    runId: run.runId,
    agentId: run.automationId,
    definition: projectAgentDefinition(run.definition),
    occurrence: run.occurrence,
    status: run.status,
    sessionId: run.sessionId,
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    finalOutput: run.finalOutput,
    errorCode: run.errorCode?.replace(/^automation_/u, "agent_") ?? null,
    errorMessage: run.errorMessage,
    createdAt: run.createdAt.toISOString()
  };
}

function parseRunCursor(cursor: string | undefined): { createdAt: string; runId: string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(cursor);
    if (typeof parsed === "object" && parsed !== null && typeof (parsed as { createdAt?: unknown }).createdAt === "string" && typeof (parsed as { runId?: unknown }).runId === "string") {
      return parsed as { createdAt: string; runId: string };
    }
  } catch {}
  throw new Error("agent run cursor is invalid");
}

function visibilityCaller(caller: { clerkUserId: string; clerkOrganizationId: string }) {
  return { principalId: caller.clerkUserId, clerkOrganizationId: caller.clerkOrganizationId };
}

async function withAgentDefinitionReadScope<T>(
  ctx: OrgScopedContext,
  agentId: string,
  work: (caller: OrgCaller & { clerkUserId: string; clerkOrganizationId: string }) => Promise<T>
): Promise<T> {
  const principal = ctx.session.auth.current;
  if (!isAutomationPrincipal(principal)) return withVerifiedAutomationMemberScope(ctx, work);
  return withOrgScope(ctx, async caller => {
    const identity = directAutomationRefinementIdentity(caller.orgId, principal);
    if (identity.automationId !== agentId) throw new Error("agent not found");
    // A service can inspect only itself. This does not grant human management
    // rights, or turn the saved mention speaker into the automation's owner.
    const owner = await authorizeAutomationOwner(caller.orgId, principal);
    return work({ ...caller, ...owner });
  });
}

export default defineTool({
  description:
    "Webhook result destinations are configured only in the agent's authenticated Settings form. Never ask for or accept a webhook URL or signing secret in chat or a tool call. Create with agent history, then link its Settings for secure setup. Existing webhook destinations stay unchanged when destinations is omitted on an edit. " +
    "For new agents, omit name unless the person explicitly supplied that exact name. Puffle assigns short, distinct names such as Radar, Quill, Scout, and Rook. Put the task title in description. Asking you to choose names means omit name, not invent a longer descriptive title. " +
    "For an explicitly requested change to an existing owned agent from an ordinary chat, use get then manage with its updatedAt. manage can change the schedule/model or pause/enable future runs without replacing unrelated settings. " +
    "This workspace's direct agents. Authoring and inspection are separate. When creating a new agent, begin by calling `workspace` with action `info`, section `agents`, and intent `agent_authoring`. A follow-up to an agent this chat already created reuses what the conversation holds; do not re-read workspace sections. When a person asks to start, create, or handle recurring work, ask minimal structured questions before calling `create`: only the choices a wrong guess would make materially different, all in the same step after discovery finishes so the cards arrive together. For every setting with a reasonable default, such as run hour, timezone, cadence detail, delivery destination, or authority, pick it and name the chosen defaults in the receipt instead of asking. Before asking, remove every setting already stated in the request or an earlier answer, every setting a stated default covers, and every setting tools can resolve. Never ask to confirm, restate, validate, or offer alternatives to an explicit fact. A named app is the source, a named folder or workspace is the provider resource, a named channel is the destination, and a described when or after condition is the trigger. A supplied resource name is exact enough until live discovery proves multiple actual matches. Never invent hypothetical ambiguity such as shared versus private or alternative apps. Resolve stable provider identifiers with tools; never ask for an internal ID that can be resolved from the supplied name. Connections and live resource discovery are prerequisites to questions about those resources. Before calling `ask_question`, verify every service needed to answer the question. Collect every independently actionable connection or permission prerequisite for the requested agent in the same authoring turn, so the console can present one setup group. Nobody is present to answer an approval card when an agent runs on its own, so look up the operations the action will use with `run` query: an operation marked `permission: asks_each_time` asks for approval on every call. When one the action needs asks each time, say before creating that every run will wait for the owner to approve it and stop if nobody does within 15 minutes, and offer to let those tools run without asking. For a source the agent only reads, include every read-only operation of that service it is likely to call on a run, such as searching, listing threads and fetching a message or thread, not only the first one found, so a later run does not stop again on a sibling read; never include a write. Change the rules through `workspace` `connection_permission` only after the person says yes, and name each tool. A missing connection blocks only questions and calls that depend on that connection. Do not stop checking another explicitly named service merely because an independent connection is missing. After presenting all currently available prerequisites, end the authoring turn. Do not put questions that depend on unfinished setup beside the prerequisite actions. When the person returns from completing setup, discover the live resources and continue authoring from there. Before a destination card, finish capability and destination discovery. Read `workspace` info sections `channels` and `integrations`, using intent agent_authoring for the compact integrations inventory without provider tool schemas: a configured native channel needs both `configured: true` and a `delivery` capability; an external account needs that destination in its live `agentDestinations` inventory. Destination adapter schemas alone are not connection evidence. Inspect every connected native delivery channel and external destination provider and its live destination directory, then offer every concrete result together. If a directory needs a route choice to inspect it, show its returned route options first, then inspect the selected route before showing destination cards. Never show a category placeholder or free-text destination while a live list can still be found. When the person asks to run on demand, manually, by @mention, or with Run now, use trigger { type: \"manual\", version: 1, config: {} }; do not invent a schedule or webhook or ask for timing. An @mention passes the message as task input and replies in the invoking chat. Draft content without publishing unless publishing was requested. For the unknown-trigger card \"What should make this happen?\", offer exactly Manual, Scheduled and Webhook. For a destination, offer every connected concrete destination, label it with its channel and workspace when needed, include Keep it in agent history, and keep large lists searchable while answers remain concrete options. A connected route that cannot enumerate targets may be one option before its target follow-up. Do not show disconnected routes. Do not use web search, web fetch, or Browser to compensate for a missing connection or manufacture resource choices. Ask only about choices that change the person's requested outcome. Never ask them to choose an implementation strategy, protocol, provider ID, deduplication mechanism, storage mechanism, or other plumbing. Do not repeat structured questions in ordinary prose. Submit one `ask_question` call with a questions array containing every unresolved independent atomic setting in the same step, so every card has one answerable decision, and never spread independent questions across steps. Give each entry a unique decision ID. Use a later batch only when an earlier answer unlocks new discovery or a genuinely dependent setting. Never put a numbered checklist or unrelated choices in one question; free-text answers are always accepted. For a custom integration, say you will create a setup link and return that link after saving. Do not call `list`, `get`, `runs`, or `run_get` unless the person explicitly asks to inspect, manage, reuse, deduplicate, or audit existing work. Use `create` for one immediately enabled agent with exactly one versioned trigger. A correction to an agent this conversation already created reuses it: pass that agent's `agentId` in the follow-up `create` call so the edit lands on the same agent instead of a second one. For every webhook trigger, include `webhookSetup` with the sending service's display name, every non-secret field and step the person needs after creation, and an HTTPS configuration URL only when it is known. Never put a secret, credential, token, or the generated webhook URL itself in `webhookSetup`; the authenticated console loads the URL separately. The setup receipt is provider-neutral and must be complete without relying on ordinary prose. Use schedule version 2 for every-N-days schedules and schedule version 1 for exact cron schedules. One-time and finite-count schedules are not supported. For a short finite sequence that can finish in the current turn through Slack, use `sleep` between steps and `outbound` for separate deliveries instead of calling `create`. Give each delivery a stable key containing its sequence position, and reuse that key when retrying the same position. There are no drafts, activation steps, or automatic retries of failed work. The owner can click Run now in the console to queue one manual run; creation itself never runs the agent. At the owner's request, browser_recovery can verify interrupted browser work and continue only after fresh proof. A request to watch, monitor, keep an eye on, or check a service for new items reads something the person already uses: use a connected account that already covers the service, and when none does and the person can open the service signed in on the web, such as a feed, dashboard, or listing, the agent's retained browser is the default source and each run diffs what it finds against the agent's own memory. Each agent runs in its own retained browser, so a first run can still ask the owner to sign in once inside that agent's browser; say so up front when the site needs an account. Connection setup is the source only when the person asks for account or API access, the task must write to the service, or the browser cannot reach the data; never register an integration merely to read a page the person can already open. Before authoring, discover every external account and resource used by the action. With zero candidates report what is missing. With one compatible candidate resolve and use it without a confirmation question. With multiple matching candidates ask the person to choose. A delivery destination works the same way: when the request does not name one and does not ask for delivery at all, keep the result in agent history as the stated default instead of asking; a request for external delivery without a named target keeps the destination undecided and follows the destination-discovery and card rules. When a connected service can enumerate valid destinations or source resources, use that inventory and offer concrete discovered resources instead of a placeholder that merely leads to another discoverable list. Never ask for a free-text resource name or show made-up examples when that action returns live choices. Never infer a trigger kind, account, provider resource, or behavior. Schedule timing, timezone, cadence detail, destination, and authority take a stated default when the request leaves them open. A reply such as you decide delegates a routine choice: apply a permitted default and state it in the receipt without asking the same setting again. Delegation never supplies an unnamed external recipient or approves publishing, payments, or destructive actions. A reply that does not answer a question is not an answer: respond to what the person meant, take the stated default when the choice has one, otherwise keep the choice open, and a choice kept open blocks creation. A non-answer never counts as picking an offered option or fallback either; only an affirmative answer does. Connection route selectors are settings too. Never infer purpose, scope, accountId, or newAccount from what the agent will eventually do. Omit an optional selector unless the person explicitly requested it or selected an exact live candidate, and let the connection tool use the service's canonical default route. Durable definitions must retain each confirmed stable provider identifier and connection identity, never only a display name or a fresh runtime guess. Supported triggers and deliveries come from the `workspace` tool's `agents` section. Model-authored external destination types are slack and email. For a requested webhook, Discord, Microsoft Teams, Zapier, Make or n8n result destination, save the agent with history and link its Settings for secure webhook setup. Never request a URL or signing secret in chat, and omit destinations when editing an agent whose existing webhook destination should stay. A Slack destination config must include target plus exactly one selected native workspace or external connection, and may include threadTs. An email destination config includes target and the exact discovered connection when an account was selected. Do not save `me` as an agent destination. When the person asks an agent to notify Slack or email, put that destination here. Do not put `outbound` in the standing instructions because an agent cannot use it to send. Use an empty destinations list when the result should remain in agent run history, whether the person asked to keep results within Puffle or it is the stated default for a request that does not ask for external delivery; console, console-chat, conversation, channel.web, and scheduled-delivery are not destination adapters. Interpret requests to keep or send results within Puffle as agent run history, using the person's meaning rather than requiring exact wording. Requests such as send to Puffle, keep it here, in this chat, in the app, or save it for me select an empty destinations list without a destination question or external destination discovery. State that results will be available in the agent's history. Still discover connections needed by the action itself, and retain any explicitly requested external delivery alongside history. This does not promise a reply in the authoring chat or create a chat destination. When creation succeeds, end with one short sentence naming the agent, when it runs, and where its results go; the console renders the full creation and setup receipt from the tool result, so do not repeat its details.",
  inputSchema,
  approval: (ctx) => {
    const mode = ctx.toolInput?.mode;
    return mode !== undefined && NEVER_APPROVED.has(mode) ? neverApproval(ctx) : undefined;
  },
  async execute(input, ctx) {
    switch (input.mode) {
      case "manage": {
        const { mode: _mode, agentId, expectedUpdatedAt, ...changes } = input;
        return runHumanWorkspaceControl(ctx, "agents:manage", input, async caller => {
          const existing = await getAutomationDefinition(caller.orgId, agentId, directAutomationAdapters);
          if (!existing || !automationDefinitionOwnedBy(existing, { principalId: caller.clerkUserId, clerkOrganizationId: caller.clerkOrganizationId })) {
            return { ok: false, error: "owned_agent_required" };
          }
          if (existing.updatedAt.toISOString() !== expectedUpdatedAt) return { ok: false, error: "agent_changed", instruction: "Read get again and review the newer settings before changing them." };
          try {
            const saved = await saveAutomationDefinitionForMember(caller, {
              automationId: agentId, expectedUpdatedAt: new Date(expectedUpdatedAt), preserveSchedule: changes.trigger === undefined,
              name: changes.name ?? existing.name, description: changes.description ?? existing.description,
              standingInstructions: changes.standingInstructions ?? existing.standingInstructions,
              ...await verifiedTargetChanges(caller, changes, existing),
              trigger: webhookTriggerWithWhen(changes.trigger ?? existing.trigger, webhookTriggerWhen(existing.trigger)),
              destinations: modelEditedDestinations(existing, changes.destinations), model: changes.model ?? existing.model,
              titleGuidance: changes.titleGuidance ?? existing.titleGuidance, memory: changes.memory ?? existing.memory,
              enabled: changes.enabled ?? existing.enabled
            });
            return { ok: true, changed: Object.keys(changes), agent: projectAgentDefinition(saved), url: `/agents/id:${saved.automationId}`,
              ...targetSaveReceipt(changes.githubTargets, changes.connectionTargets),
              instruction: "Saved settings govern future runs. An already running occurrence was not cancelled or restarted. A successful chat read is not proof an unattended run succeeded; check a new run before reporting the blocker cleared." };
          } catch (cause) {
            if (cause instanceof GitHubTargetsNotSavedError || cause instanceof ConnectionTargetsNotSavedError) return agentSaveFailure(cause);
            if (cause instanceof AutomationDefinitionStaleError) return { ok: false, error: "agent_changed", instruction: "Read get again; a concurrent edit was not overwritten." };
            if (cause instanceof AutomationDefinitionOwnershipError) return { ok: false, error: "owned_agent_required" };
            throw cause;
          }
        });
      }
      case "browser_recovery":
        return withVerifiedAutomationMemberScope(ctx, async caller => {
          const { recoverAutomationBrowserForMember } = await import("../lib/automation-browser-recovery");
          const result = await recoverAutomationBrowserForMember({ orgId: caller.orgId, principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId, sessionId: ctx.session.id },
            { automationId: input.agentId, failureToken: input.failureToken, action: input.action,
              ...(input.action === "continue" ? { requestId: input.requestId ?? ctx.callId } : {}),
              ...(input.confirmedOrigin === undefined ? {} : { confirmedOrigin: input.confirmedOrigin }) });
          if (!result.ok) return result;
          if ("runId" in result) return { ...result, url: `/agents/${input.agentId}`, instruction: "Recovery has started. It checks the earlier action before continuing. Do not claim that the task is finished yet." };
          if ("originConfirmationRequired" in result) return { ...result, instruction: "Sign-in returned to a different website. Ask the owner to confirm this exact website and account before recovery. Do not infer confirmation from the redirect." };
          return { ok: true, url: `/agents/id:${input.agentId}`,
            ...("agent" in result && result.agent ? { agent: projectAgentDefinition(result.agent) } : { instruction: "Open this agent in the console and select Sign in again. Confirm the intended website account there. Do not send credentials in chat." }) };
        });
      // An agent is private to its owner until they share it, so inspection
      // sees only agents the verified member owns or was shared.
      case "list":
        return withVerifiedAutomationMemberScope(ctx, async caller => ({
          agents: (await listDirectAutomationDefinitions(caller.orgId))
            .filter(definition => automationDefinitionVisibleTo(definition, visibilityCaller(caller)))
            .map(projectAgentDefinition)
        }));
      case "get":
        return withAgentDefinitionReadScope(ctx, input.agentId, async caller => {
          const definition = await getAutomationDefinition(caller.orgId, input.agentId, directAutomationAdapters);
          if (definition === null || !automationDefinitionVisibleTo(definition, visibilityCaller(caller))) throw new Error("agent not found");
          return projectAgentDefinition(definition);
        });
      case "runs":
        return withVerifiedAutomationMemberScope(ctx, async caller => {
          const orgId = caller.orgId;
          const definition = await getAutomationDefinition(orgId, input.agentId, directAutomationAdapters);
          if (definition === null || !automationDefinitionVisibleTo(definition, visibilityCaller(caller))) throw new Error("agent not found");
          const before = parseRunCursor(input.cursor);
          const page = await listAutomationDefinitionRunPage(orgId, input.agentId, { limit: input.limit ?? 50, before });
          return { runs: page.runs.map(run => projectAutomationDefinitionRun(run)!), nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null };
        });
      case "run_get":
        return withVerifiedAutomationMemberScope(ctx, async caller => {
          const orgId = caller.orgId;
          const direct = await getAutomationDefinitionRun(orgId, input.runId);
          const definition = await getAutomationDefinition(orgId, input.agentId, directAutomationAdapters) ?? (direct ? deletedAgentRunDefinition(direct) : null);
          if (direct !== null && direct.automationId === input.agentId && definition !== null
            && automationDefinitionVisibleTo(definition, visibilityCaller(caller))) return projectAutomationDefinitionRun(direct);
          throw new Error("agent run not found");
        });
      case "create": {
        const { mode: _mode, webhookSetup, runsWhen, agentId, ...definition } = input;
        return withVerifiedAutomationMemberScope(ctx, async (caller) => {
          const existing = agentId === undefined ? null : await getAutomationDefinition(caller.orgId, agentId, directAutomationAdapters);
          if (existing !== null && (definition.connectionTargets !== undefined || definition.githubTargets !== undefined)
            && !automationDefinitionOwnedBy(existing, caller)) throw new AutomationDefinitionOwnershipError();
          const targets = await verifiedTargetChanges(caller, definition, existing ?? {});
          const { connectionTargets: _connectionTargets, githubTargets: _githubTargets, ...settings } = definition;
          // A correction reuses create with the existing agentId. The save
          // preserves the pending scheduled occurrence when the trigger is
          // unchanged: a rename or instruction edit must not postpone the run.
          const saved = await saveAutomationDefinitionForMember(caller, {
            ...settings,
            destinations: modelEditedDestinations(existing ?? { destinations: [] }, settings.destinations),
            name: settings.name ?? existing?.name ?? "",
            ...targets,
            trigger: webhookTriggerWithWhen(definition.trigger, runsWhen),
            ...(agentId === undefined ? {} : { automationId: agentId })
          });
          const webhookEndpoint = saved.webhookEndpoint;
          const url = `/agents/id:${saved.automationId}`;
          const { webhookEndpoint: _privateWebhookEndpoint, webhookEndpointCreated: _webhookEndpointCreated, ...agent } = saved;
          return {
            saved: true,
            ...targetSaveReceipt(definition.githubTargets, definition.connectionTargets),
            firesBeforeActivation: true,
            url,
            receipt: createAgentCreationReceipt({
              agent: { agentId: saved.automationId, name: saved.name, description: saved.description, trigger: saved.trigger, destinations: saved.destinations, model: saved.model, enabled: saved.enabled, avatarTone: saved.avatarTone, avatarShape: saved.avatarShape, webhookEndpointCreated: saved.webhookEndpointCreated },
              ...(webhookEndpoint === undefined ? {} : { webhookEndpoint }),
              ...(webhookSetup === undefined ? {} : { webhookSetup })
            }),
            agent: projectAgentDefinition(agent)
          };
        }).catch(agentSaveFailure);
      }
      case "update": {
        const { mode: _mode, ...changes } = input;
        return withVerifiedAutomationMemberScope(ctx, async (caller) => {
          const identity = directAutomationSessionIdentity(caller.orgId, ctx.session.auth);
          if (memberId(caller) !== identity.owner.principalId || caller.clerkOrganizationId !== identity.owner.clerkOrganizationId) {
            throw new Error("only this agent's owner can change it from its session");
          }
          const existing = await getAutomationDefinition(caller.orgId, identity.automationId, directAutomationAdapters);
          if (existing === null) throw new Error("agent not found");
          if (!automationDefinitionOwnedBy(existing, { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId })) {
            throw new AutomationDefinitionOwnershipError();
          }
          const saved = await saveAutomationDefinitionForMember(caller, {
            automationId: identity.automationId,
            expectedUpdatedAt: existing.updatedAt,
            preserveSchedule: changes.trigger === undefined,
            name: changes.name ?? existing.name,
            description: changes.description ?? existing.description,
            standingInstructions: changes.standingInstructions ?? existing.standingInstructions,
            ...await verifiedTargetChanges(caller, changes, existing),
            trigger: webhookTriggerWithWhen(changes.trigger ?? existing.trigger, webhookTriggerWhen(existing.trigger)),
            destinations: modelEditedDestinations(existing, changes.destinations),
            model: changes.model ?? existing.model,
            titleGuidance: changes.titleGuidance ?? existing.titleGuidance,
            memory: changes.memory ?? existing.memory,
            enabled: changes.enabled ?? existing.enabled
          });
          return {
            updated: true,
            url: `/agents/id:${saved.automationId}`,
            changed: Object.keys(changes),
            ...targetSaveReceipt(changes.githubTargets, changes.connectionTargets),
            instruction: "Saved settings govern future runs only. Check a new unattended run before saying the connection blocker is cleared. Existing approvals, uncertain writes and running snapshots were not changed.",
            agent: projectAgentDefinition(saved)
          };
        }).catch(agentSaveFailure);
      }
      case "propose_update":
        return withOrgScope(ctx, async ({ orgId }) => {
          const identity = directAutomationRefinementIdentity(orgId, ctx.session.auth.current);
          const run = await getAutomationDefinitionRun(orgId, identity.runId);
          if (run === null || run.automationId !== identity.automationId || run.status !== "running") {
            throw new Error("agent run is no longer active");
          }
          if (run.occurrence.source !== "agent-mention" || run.occurrence.event !== "invoked") {
            throw new Error("an edit can only be proposed while answering a named mention");
          }
          // The invoking conversation and speaker were fixed when the mention was
          // accepted from verified route auth; neither is a model argument.
          const { conversationId, speakerId, conversation } = agentEditConversation(run);
          if (!ctx.session.id || !ctx.callId) {
            return { ok: false, failed: true, proposed: false, code: "agent_edit_identity_required", message: "The approval could not be prepared without a durable tool call identity. Nothing was changed." };
          }
          const existing = await getAutomationDefinition(orgId, identity.automationId, directAutomationAdapters);
          if (existing === null) throw new Error("agent definition not found");
          const { mode: _mode, summary, ...changes } = input;
          const proposed: Record<string, unknown> = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
          if (changes.destinations !== undefined) {
            proposed.destinations = agentDestinationReferences(modelEditedDestinations(existing, changes.destinations));
          }
          const proposal = await createAgentEditProposal({
            proposalId: operationIdempotencyKey(JSON.stringify(["agent-edit", orgId, identity.automationId, identity.runId]),
              JSON.stringify([ctx.session.id, ctx.callId]), { format: "uuid", maxLength: null }),
            orgId,
            automationId: identity.automationId,
            runId: identity.runId,
            chatSessionId: conversationId,
            speakerId,
            summary,
            changes: proposed,
            before: agentEditSnapshot(existing, Object.keys(proposed)),
            baseUpdatedAt: existing.updatedAt
          });
          if (proposal.status !== "pending") {
            return { proposed: false, proposalId: proposal.proposalId, changed: Object.keys(proposal.changes), status: proposal.status };
          }
          if (conversation.type === "slack") {
            const delivery = await presentSlackAgentEdit(orgId, conversation, proposal);
            if (!delivery.ok) return {
              ok: false, failed: true, proposed: true, proposalId: proposal.proposalId, changed: Object.keys(proposal.changes),
              status: "approval_delivery_unconfirmed", code: delivery.code,
              message: "The proposal is saved, but Slack delivery could not be confirmed. Nothing has been applied. Do not create a replacement proposal."
            };
          }
          // Tell the model whether the person who asked can apply it, so the reply
          // does not send someone who cannot edit this agent to a button they lack.
          const speaker = /^clerk:(.+)$/u.exec(speakerId)?.[1];
          const speakerCanApply = speaker === undefined ? undefined : automationDefinitionEditableBy(existing, {
            principalId: speaker, clerkOrganizationId: existing.owner?.clerkOrganizationId ?? ""
          });
          return { proposed: true, proposalId: proposal.proposalId, changed: Object.keys(proposal.changes),
            status: speakerCanApply === false ? "waiting_for_the_owner_the_person_can_request_owner_approval_in_the_chat"
              : "waiting_for_the_person_to_apply_it_in_the_chat" };
        });
      case "refine_instructions":
        return withOrgScope(ctx, async ({ orgId }) => {
          const identity = directAutomationRefinementIdentity(orgId, ctx.session.auth.current);
          await authorizeAutomationMemberOrganization(orgId, {
            clerkUserId: identity.owner.principalId,
            clerkOrganizationId: identity.owner.clerkOrganizationId
          });
          const existing = await getAutomationDefinition(orgId, identity.automationId, directAutomationAdapters);
          if (!existing) throw new Error("agent definition not found");
          const standingInstructions = input.standingInstructions.trim();
          const appRequirements = null;
          const refinement = await refineAutomationDefinitionStandingInstructions({
            orgId,
            automationId: identity.automationId,
            runId: identity.runId,
            owner: identity.owner,
            standingInstructions,
            appRequirements
          });
          if (refinement === null) throw new Error("agent run is no longer eligible to refine future instructions");
          return { saved: true, refinementId: refinement.refinementId };
        }).catch(nativeSlackSaveFailure);
      case "delete":
        return withVerifiedAutomationMemberScope(ctx, async (caller) => {
          const existing = await getAutomationDefinition(caller.orgId, input.agentId, directAutomationAdapters);
          if (existing !== null && !automationDefinitionOwnedBy(existing, { principalId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId })) {
            throw new AutomationDefinitionOwnershipError("delete");
          }
          const deleted = await deleteDirectAutomationDefinition(caller.orgId, input.agentId);
          return { ok: deleted, deleted };
        });
      default:
        return unsupportedMode(input);
    }
  }
});

function unsupportedMode(input: never): never {
  throw new Error(`unsupported agent mode: ${String((input as { mode?: unknown }).mode)}`);
}
