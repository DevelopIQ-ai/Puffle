import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient, QueryResultRow } from "pg";
import { query, transaction } from "./db";
import { agentNameKey, distinctiveAgentName } from "./agent-naming";
import { automationAdmissionOpen, requireAutomationAdmission } from "./automation-admission";
import { AUTOMATION_BROWSER_SESSION_BLOCKER_SQL, automationDefinitionHealthSummaries, clearAutomationDefinitionPause, recordAutomationDefinitionRunOutcome, retireAutomationVerificationPauses, type AutomationDefinitionHealthSummary } from "./automation-definition-health";
// Bounded worker recovery is independent of model task errors.
const AUTOMATION_SESSION_RECOVERY_LIMIT = 3;
import { stampAutomationRunResolution } from "./automation-run-resolution";
import { validateAutomationGitHubWebhookFilters } from "./automation-github-webhook";
import { AUTOMATION_RUN_ARTIFACT_LIMIT, listChatArtifacts, type ChatArtifact } from "./chat-artifacts";

export const AUTOMATION_FINAL_OUTPUT_MAX_BYTES = 1024 * 1024;

function boundedAutomationReport(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= AUTOMATION_FINAL_OUTPUT_MAX_BYTES) return value;
  const marker = "\n\n[Report truncated at the 1 MiB output limit.]";
  let end = AUTOMATION_FINAL_OUTPUT_MAX_BYTES - Buffer.byteLength(marker, "utf8");
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8").trimEnd() + marker;
}

/** Keep the sender's body-field shape; only reportSend.report holds its text. */
function reportSenderTemplate(value: Record<string, unknown>): Record<string, unknown> {
  const args = structuredClone(value);
  const object = (v: unknown): Record<string, unknown> | null => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  const nested = object(args.input);
  for (const place of [args, nested, object(nested?.body)]) {
    if (!place) continue;
    for (const field of ["body", "text", "content", "message", "message_text", "html", "body_text", "body_html"]) {
      if (typeof place[field] === "string") place[field] = "";
    }
  }
  if (Buffer.byteLength(JSON.stringify(args), "utf8") > AUTOMATION_FINAL_OUTPUT_MAX_BYTES) throw new Error("Agent report sender arguments are too large.");
  return args;
}
import { AUTOMATION_HELD_WRITE_CANDIDATE_SQL, automationConnectorJournal, automationHeldWrites, type AutomationConnectorOperation } from "./automation-operation-journal";
import { validateAutomationGitHubTargets, validateAutomationConnectionTargets, legacyAutomationGitHubTargets,
  type AutomationGitHubTarget, type AutomationConnectionTarget } from "./automation-dependencies";
import { agentAvatarShape, agentAvatarTone, isAgentAvatarShape, type AgentAvatarShape, type AgentAvatarTone } from "./agent-avatar-tone";

export interface VersionedAutomationAdapterConfig {
  type: string;
  version: number;
  config: unknown;
}

export interface AutomationDestinationConfig extends VersionedAutomationAdapterConfig {
  destinationId: string;
}

export interface AutomationDefinitionOwner {
  principalId: string;
  clerkOrganizationId: string;
}

export interface AutomationDefinitionSharing {
  /** Member principal ids that may edit and save the definition. */
  editors: string[];
  /** Every current member may edit and save the definition. */
  orgWide: boolean;
}

export interface AutomationAppRequirements {
  version: 1;
  definitionHash: string;
  apps: Array<{ service: string; integration: string; connection: string; tools: string[] }>;
}

export interface AutomationDefinitionInput {
  orgId: string;
  automationId?: string;
  name: string;
  /** A short job label, shown beside the agent's name. */
  description?: string;
  owner: AutomationDefinitionOwner;
  standingInstructions: string;
  trigger: VersionedAutomationAdapterConfig;
  destinations: AutomationDestinationConfig[];
  model: string;
  titleGuidance: string;
  memory: string;
  appRequirements?: AutomationAppRequirements | null;
  githubTargets?: AutomationGitHubTarget[];
  connectionTargets?: AutomationConnectionTarget[];
  enabled?: boolean;
  nextScheduleAt?: Date;
}

export interface AutomationDefinition extends AutomationDefinitionInput {
  automationId: string;
  enabled: boolean;
  /** The pre-migration name remains a working mention. Not caller-editable. */
  legacyName?: string;
  /** Who beyond the owner may edit; deletion stays owner-only. */
  sharing: AutomationDefinitionSharing;
  /** Picked by the database at creation so no two agents in a workspace share a colour while one is free. */
  avatarTone: AgentAvatarTone;
  /** The character it is drawn as; a puffle until a person picks another. */
  avatarShape: AgentAvatarShape;
  createdAt: Date;
  updatedAt: Date;
  health?: AutomationDefinitionHealthSummary | undefined;
}

export interface NormalizedAutomationOccurrence {
  deliveryId: string;
  source: string;
  event: string;
  occurredAt: string;
  payload: unknown;
  /** An opaque reference to trusted raw input, never the raw input itself. */
  trustedEventId?: string;
}

export type AutomationWebhookSignatureScheme = "puffle-hmac" | "standard-webhooks" | "github" | "stripe" | "linear";
export const AUTOMATION_WEBHOOK_SIGNATURE_SCHEMES: readonly AutomationWebhookSignatureScheme[] = ["puffle-hmac", "standard-webhooks", "github", "stripe", "linear"];

/**
 * A trusted runtime-only representation. Do not return this object from a
 * console route because it intentionally carries the sealed signing secret.
 */
export interface AutomationDefinitionWebhookEndpoint {
  orgId: string;
  endpointId: string;
  automationId: string;
  generation: number;
  publicRouteId: string;
  sealedSecret: string;
  signatureScheme: AutomationWebhookSignatureScheme;
  signingRequired: boolean;
  state: "active" | "disabled" | "retired";
  createdAt: Date;
  updatedAt: Date;
}

export interface AutomationDefinitionRun {
  orgId: string;
  runId: string;
  automationId: string;
  definition: AutomationDefinition & { appRequirementsDestinations?: AutomationDestinationConfig[] };
  /** Who could see the agent when it was deleted. Absent while it exists, or if deleted before this was recorded. */
  deletedAgentSharing?: AutomationDefinitionSharing;
  occurrence: NormalizedAutomationOccurrence;
  status: "queued" | "running" | "completed" | "failed";
  leaseToken: string | null;
  leaseUntil: Date | null;
  sessionId: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  finalOutput: string | null;
  modelNotice?: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  resultRepairAttempts: number;
  resultRepairReason: AutomationDefinitionResultRepairReason | null;
  resultRepairMessage: string | null;
  resultRepairState: unknown | null;
  accessWaitExecutionId?: string | null;
  accessWaitCallId?: string | null;
  /** What a parked run waits for a person to answer, and when it gives up. */
  inputWait?: { kind: string; prompt: string | null; expiresAt: Date | null } | null;
  /** A parked connector approval card the owner must answer, and when the run gives up on it. */
  approvalWait?: { expiresAt: Date | null } | null;
  /**
   * Immutable fan-out plan and outcome rows. A completed run can have no
   * deliveries, which means its canonical result remains in the run session.
   */
  deliveries: AutomationDefinitionDelivery[];
  createdAt: Date;
  /** Model work the run did, summed over its model calls; absent before its first call finished. */
  usage?: AutomationRunUsage | null;
}

export interface AutomationRunUsage {
  readonly modelCalls: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
  /** Present only when the provider reported a cost for every call. */
  readonly costUsd?: number;
  readonly model?: string;
}

export type AutomationDefinitionResultRepairReason =
  | "model_reported_failed"
  | "result_invalid"
  | "result_empty"
  | "session_start_failed"
  | "verification_incomplete"
  | "turn_failed"
  | "delivery_incomplete"
  | "session_failed"
  | "session_completed_without_output";

export interface AutomationDefinitionResultRepairState {
  version: 1;
  hasEarlierFinishedRun?: boolean;
  reportDeliveryVersion?: 1;
  reportSendDestinations?: Record<string, { destinationId: string; connection: string; tool: string; target: string; subject: string;
    waitExpired?: true; waitDeclined?: true }>;
  /** Runtime-owned report-only continuation, never authored by a model call. */
  reportSend?: { destinationId: string; connection: string; tool: string; target: string; subject: string; report: string;
    reportDeliveryKey: string; arguments: Record<string, unknown>;
    waitExpired?: true;
    waitDeclined?: true;
    taskOutcome?: { status: "completed" | "failed"; errorCode: string | null; blocker?: "missing_connection" | "missing_input" | "source_unavailable" } };
  onlyOwnerActionFailures?: boolean;
  /** A tool failed in a way the owner cannot fix, so the run stays reportable. */
  unexpectedActionFailure?: boolean;
  recoverableActionFailures?: string[];
  methodBlockers?: Record<string, string>;
  priorSessionId?: string;
  actionVerificationRequired?: boolean;
  /** Earlier uncertainty without an action ID must survive classification of later calls. */
  untrackedActionUncertainty?: boolean;
  verificationReadCallId?: string;
  verificationReadCallIds?: string[];
  /** Catalog-classified reads recorded before dispatch, independently of channel snapshots. */
  readOnlyActionCallIds?: string[];
  /** Repair turns spent per reason. Written only by the repair request, kept across checkpoints. */
  repairCounts?: Record<string, number>;
  /** The execution-owned source of truth for connector outcomes and replay. */
  connectorOperations?: Record<string, AutomationConnectorOperation>;
  /** Runtime-confirmed refusals, independent of channel snapshots. */
  providerRefusals?: { connection: string; tool: string; status: number; at: string }[];
  /** Owner decisions about finished runs, independent of channel snapshots. */
  releasedConnectorWrites?: { operation: string; label: { connection: string; tool: string } | null;
    outcome: "not_sent" | "done"; releasedBy: string; releasedAt: string }[];
  /** In-flight or failed provider reads. Only their own successful retry clears them. */
  pendingConnectorReads?: Record<string, { connection: string; claimId: string; outerCallId: string }>;
  /** Runtime-owned writes that have not returned a confirmed provider result. */
  pendingConnectorWrites?: Record<string, string>;
  /** Exclusive keyless dispatch claims and confirmed outcomes, owned by the runtime. */
  unkeyedConnectorWrites?: Record<string, { claimId: string; outerCallId: string; state: "pending" | "confirmed"; result?: unknown }>;
  verificationRequirements?: Record<string, { connection: string | null; callIds: string[] }>;
  pendingWriteRequirements?: Record<string, {
    connection: string | null;
    callIds: string[];
    operationFingerprint: string | null;
    browser: boolean;
  }>;
  blockedOperationFingerprints?: string[];
  browserWriteAttempted?: boolean;
  /** Runtime-accepted verification reads authorizing a new continuation attempt. */
  browserContinuationProof?: string[];
  browserSignInOrigin?: string;
  verificationRequirementOverflow?: boolean;
  actionOutcomeUnknown?: boolean;
  writeAttempted: boolean;
}

export type AutomationDefinitionDeliveryStatus = "pending" | "claimed" | "delivered" | "failed";

const MAX_ACTIVE_DIRECT_AUTOMATION_RUNS = 100;

/** One independently terminal outcome for one destination in a direct run. */
export interface AutomationDefinitionDelivery {
  orgId: string;
  deliveryId: string;
  runId: string;
  destination: AutomationDestinationConfig;
  /** Stable across recovery and computed without a model or adapter call. */
  deliveryKey: string;
  status: AutomationDefinitionDeliveryStatus;
  /** Persisted claims, including retries after an uncertain worker interruption. */
  attemptCount?: number;
  claimedAt: Date | null;
  settledAt: Date | null;
  receipt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type DueAutomationDefinitionSchedule = {
  automationId: string;
  timezone: string;
  nextFireAt: Date | null;
} & ({ cron: string } | { everyDays: number; time: string });

export interface AutomationDefinitionRunPage {
  runs: AutomationDefinitionRun[];
  nextCursor: { createdAt: string; runId: string } | null;
}

export interface AutomationDefinitionInstructionRefinement {
  orgId: string;
  refinementId: string;
  automationId: string;
  runId: string;
  previousInstructions: string;
  refinedInstructions: string;
  createdAt: Date;
}

export interface AutomationAdapter {
  type: string;
  version: number;
  validate(config: unknown): unknown;
}

export interface AutomationAdapterRegistry {
  validateTrigger(input: VersionedAutomationAdapterConfig): VersionedAutomationAdapterConfig;
  validateDestination(input: AutomationDestinationConfig): AutomationDestinationConfig;
  supportsTrigger(input: VersionedAutomationAdapterConfig): boolean;
  supportsDestination(input: AutomationDestinationConfig): boolean;
}

export type AutomationDefinitionOwnerAuthorizer = (input: { orgId: string; owner: AutomationDefinitionOwner }) => Promise<void>;

interface DefinitionSnapshot {
  name: string;
  description?: string;
  legacy_name?: string | null;
  owner_principal_id: string;
  owner_clerk_organization_id: string;
  standing_instructions: string;
  trigger_config: unknown;
  destinations: unknown;
  model: string;
  title_guidance: string;
  memory: string;
  app_requirements?: unknown;
  github_targets?: unknown;
  connection_targets?: unknown;
  app_requirements_destinations?: unknown;
  enabled: boolean;
  sharing?: unknown;
  deleted_agent_sharing?: unknown;
  avatar_tone: string;
  avatar_shape?: string;
  created_at: Date;
  updated_at: Date;
}

interface DefinitionRow extends DefinitionSnapshot, QueryResultRow {
  org_id: string;
  agent_id: string;
}

interface DefinitionRunRow extends QueryResultRow {
  usage?: AutomationRunUsage | null;
  org_id: string;
  run_id: string;
  agent_id: string;
  definition_snapshot: unknown;
  occurrence: unknown;
  status: "queued" | "running" | "completed" | "failed";
  lease_token: string | null;
  lease_until: Date | null;
  session_id: string | null;
  started_at: Date | null;
  finished_at: Date | null;
  final_output: string | null;
  model_notice: string | null;
  error_code: string | null;
  error_message: string | null;
  result_repair_attempts: number;
  result_repair_reason: AutomationDefinitionResultRepairReason | null;
  result_repair_message: string | null;
  result_repair_state: unknown | null;
  access_wait_execution_id: string | null;
  access_wait_call_id?: string | null;
  input_wait_kind?: string | null;
  input_wait_prompt?: string | null;
  input_wait_expires_at?: Date | null;
  created_at: Date;
}

interface DefinitionDeliveryRow extends QueryResultRow {
  org_id: string;
  delivery_id: string;
  run_id: string;
  destination_snapshot: unknown;
  delivery_key: string;
  status: AutomationDefinitionDeliveryStatus;
  claimed_at: Date | null;
  claim_token: string | null;
  attempt_count: number;
  settled_at: Date | null;
  receipt: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: Date;
  updated_at: Date;
}

interface DefinitionWebhookEndpointRow extends QueryResultRow {
  org_id: string;
  endpoint_id: string;
  agent_id: string;
  generation: string;
  public_route_id: string;
  sealed_secret: string;
  signature_scheme: AutomationWebhookSignatureScheme;
  signing_required: boolean;
  state: "active" | "disabled" | "retired";
  created_at: Date;
  updated_at: Date;
}

function required(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} is required`);
  return normalized;
}

async function lockDefinitionForRun(client: PoolClient, orgId: string, runId: string): Promise<DefinitionRow | null> {
  const run = (await client.query<{ agent_id: string }>(
    `SELECT agent_id FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2`,
    [orgId, runId]
  )).rows[0];
  if (!run) return null;
  return (await client.query<DefinitionRow>(
    `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
    [orgId, run.agent_id]
  )).rows[0] ?? null;
}

async function lockDefinitions(client: PoolClient, orgId: string, automationIds: string[]): Promise<void> {
  for (const automationId of [...new Set(automationIds)].sort()) {
    await client.query(
      `SELECT agent_id FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [orgId, automationId]
    );
  }
}

function adapterKey(type: string, version: number): string {
  return `${required(type, "adapter type")}:${version}`;
}

function versionedConfig(value: unknown, label: string): VersionedAutomationAdapterConfig {
  if (!value || typeof value !== "object") throw new Error(`${label} is invalid`);
  const config = value as { type?: unknown; version?: unknown; config?: unknown };
  if (typeof config.type !== "string" || typeof config.version !== "number" || !Number.isSafeInteger(config.version) || config.version < 1 || !("config" in config)) {
    throw new Error(`${label} is invalid`);
  }
  return { type: required(config.type, `${label} type`), version: config.version, config: config.config };
}

function destinationConfig(value: unknown): AutomationDestinationConfig {
  const destination = versionedConfig(value, "destination") as AutomationDestinationConfig;
  if (!value || typeof value !== "object" || typeof (value as { destinationId?: unknown }).destinationId !== "string") {
    throw new Error("destination is invalid");
  }
  return { ...destination, destinationId: required((value as { destinationId: string }).destinationId, "destination id") };
}

function sharingConfig(value: unknown): AutomationDefinitionSharing {
  if (!value || typeof value !== "object") return { editors: [], orgWide: false };
  const sharing = value as { editors?: unknown; orgWide?: unknown };
  return {
    editors: Array.isArray(sharing.editors) ? sharing.editors.filter((editor): editor is string => typeof editor === "string") : [],
    orgWide: sharing.orgWide === true
  };
}

function appRequirementsConfig(value: unknown): AutomationAppRequirements | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const requirements = value as Record<string, unknown>;
  if (requirements.version !== 1 || typeof requirements.definitionHash !== "string"
    || !/^[a-f0-9]{64}$/i.test(requirements.definitionHash)
    || !Array.isArray(requirements.apps) || requirements.apps.length > 30) return null;
  const identifier = (input: unknown): input is string => typeof input === "string"
    && input.length > 0 && input.length <= 512 && input.trim() === input && !/[\u0000-\u001f\u007f]/u.test(input);
  const apps: AutomationAppRequirements["apps"] = [];
  for (const value of requirements.apps) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const app = value as Record<string, unknown>;
    if (!identifier(app.service) || !identifier(app.integration) || !identifier(app.connection)
      || !Array.isArray(app.tools) || app.tools.length === 0 || app.tools.length > 30
      || /[*?]/u.test(app.connection)) return null;
    const tools: unknown[] = [...app.tools];
    if (!tools.every((tool): tool is string => identifier(tool) && !/[*?]/u.test(tool))) return null;
    const path = app.connection.split(".");
    if (path.length !== 3 || path[0] !== app.integration || (path[1] !== "org" && path[1] !== "user") || !path.every(identifier)) return null;
    apps.push({ service: app.service, integration: app.integration, connection: app.connection, tools });
  }
  return { version: 1, definitionHash: requirements.definitionHash, apps };
}

export function validateAutomationAppRequirements(value: unknown): AutomationAppRequirements {
  const requirements = appRequirementsConfig(value);
  if (!requirements) throw new Error("app requirements are invalid");
  return requirements;
}

/**
 * A trigger as it decides when the agent runs. A link trigger's `when` only
 * says in words what starts the agent, for people reading it, so rewording it
 * neither re-checks the agent's Plugins nor cancels its queued runs.
 */
function automationTriggerBehavior(trigger: unknown): unknown {
  if (!trigger || typeof trigger !== "object") return trigger;
  const { type, config } = trigger as { type?: unknown; config?: unknown };
  if (type !== "webhook" || !config || typeof config !== "object" || !("when" in config)) return trigger;
  const { when: _when, ...behavior } = config as Record<string, unknown>;
  return { ...trigger, config: behavior };
}

export function automationAppRequirementsDefinitionHash(input: Pick<AutomationDefinitionInput, "orgId" | "owner" | "standingInstructions"> & Partial<Pick<AutomationDefinitionInput, "name" | "titleGuidance" | "memory" | "trigger" | "destinations">>): string {
  const serialized = JSON.stringify({
    orgId: input.orgId,
    owner: input.owner,
    name: input.name ?? "",
    standingInstructions: input.standingInstructions,
    titleGuidance: input.titleGuidance ?? "",
    memory: input.memory ?? "",
    trigger: automationTriggerBehavior(input.trigger ?? null),
    destinations: input.destinations ?? []
  }, (_key, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
  return createHash("sha256").update(serialized).digest("hex");
}

function definitionFromRow(row: DefinitionRow, adapters: AutomationAdapterRegistry): AutomationDefinition {
  const trigger = versionedConfig(row.trigger_config, "stored trigger");
  const destinations = Array.isArray(row.destinations) ? row.destinations.map(destinationConfig) : (() => { throw new Error("stored destinations are invalid"); })();
  const compatible = adapters.supportsTrigger(trigger) && destinations.every(destination => adapters.supportsDestination(destination));
  const definition: AutomationDefinition = {
    orgId: row.org_id,
    automationId: row.agent_id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    ...(row.legacy_name ? { legacyName: row.legacy_name } : {}),
    owner: { principalId: row.owner_principal_id, clerkOrganizationId: row.owner_clerk_organization_id },
    standingInstructions: row.standing_instructions,
    trigger,
    destinations,
    model: row.model,
    titleGuidance: row.title_guidance,
    memory: row.memory,
    appRequirements: appRequirementsConfig(row.app_requirements),
    ...(row.github_targets == null ? {} : { githubTargets: validateAutomationGitHubTargets(row.github_targets) }),
    ...(row.connection_targets == null ? {} : { connectionTargets: validateAutomationConnectionTargets(row.connection_targets) }),
    enabled: row.enabled && compatible,
    sharing: sharingConfig(row.sharing),
    avatarTone: agentAvatarTone(row.avatar_tone),
    avatarShape: agentAvatarShape(row.avatar_shape),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
  // A migrated name is cosmetic. Keep the saved account choices and recognize
  // their original hash until the next save persists the current one.
  if (definition.legacyName && definition.appRequirements
    && definition.appRequirements.definitionHash === automationAppRequirementsDefinitionHash({ ...definition, name: definition.legacyName })) {
    definition.appRequirements = { ...definition.appRequirements, definitionHash: automationAppRequirementsDefinitionHash(definition) };
  }
  return definition;
}

function definitionRunFromRow(row: DefinitionRunRow, deliveries: AutomationDefinitionDelivery[] = []): AutomationDefinitionRun {
  if (!row.definition_snapshot || typeof row.definition_snapshot !== "object") throw new Error("stored definition snapshot is invalid");
  const snapshot = row.definition_snapshot as DefinitionSnapshot;
  const definition = definitionFromStoredSnapshot({ ...snapshot, org_id: row.org_id, agent_id: row.agent_id });
  const occurrence = normalizedOccurrence(row.occurrence);
  return {
    orgId: row.org_id, runId: row.run_id, automationId: row.agent_id, definition, occurrence,
    ...(snapshot.deleted_agent_sharing === undefined ? {} : { deletedAgentSharing: sharingConfig(snapshot.deleted_agent_sharing) }),
    status: row.status, sessionId: row.session_id, startedAt: row.started_at, finishedAt: row.finished_at,
    leaseToken: row.lease_token, leaseUntil: row.lease_until,
    finalOutput: row.final_output, modelNotice: row.model_notice ?? null, errorCode: row.error_code, errorMessage: row.error_message,
    resultRepairAttempts: row.result_repair_attempts,
    resultRepairReason: row.result_repair_reason,
    resultRepairMessage: row.result_repair_message,
    resultRepairState: row.result_repair_state,
    accessWaitExecutionId: row.access_wait_execution_id ?? null,
    ...(row.access_wait_call_id ? { accessWaitCallId: row.access_wait_call_id } : {}),
    ...(row.access_wait_execution_id?.startsWith(AUTOMATION_INPUT_WAIT_PREFIX) ? {
      inputWait: { kind: row.input_wait_kind ?? "input", prompt: row.input_wait_prompt ?? null, expiresAt: row.input_wait_expires_at ?? null }
    } : row.access_wait_execution_id ? { approvalWait: { expiresAt: row.input_wait_expires_at ?? null } } : {}),
    deliveries,
    createdAt: row.created_at,
    usage: row.usage ?? null
  };
}

/**
 * Adds one finished model call to its run. Only the run's own session counts:
 * the agent's session is shared with the owner's follow-ups, which are not
 * the run's work. Cost stays absent unless every call reported one.
 */
export async function recordAutomationDefinitionRunUsage(input: {
  orgId: string; runId: string; sessionId: string; model?: string;
  inputTokens?: number; cacheReadTokens?: number; outputTokens?: number; costUsd?: number;
}): Promise<boolean> {
  const count = (value: number | undefined) => Number.isFinite(value) && (value ?? 0) >= 0 ? Math.round(value!) : 0;
  const rows = await query(
    `UPDATE automation_definition_runs SET usage=jsonb_strip_nulls(jsonb_build_object(
        'modelCalls', COALESCE((usage->>'modelCalls')::bigint,0)+1,
        'inputTokens', COALESCE((usage->>'inputTokens')::bigint,0)+$4,
        'cacheReadTokens', COALESCE((usage->>'cacheReadTokens')::bigint,0)+$5,
        'outputTokens', COALESCE((usage->>'outputTokens')::bigint,0)+$6,
        'costUsd', CASE WHEN $7::double precision IS NULL OR (usage IS NOT NULL AND usage->'costUsd' IS NULL) THEN NULL
          ELSE COALESCE((usage->>'costUsd')::double precision,0)+$7::double precision END,
        'model', COALESCE($8::text, usage->>'model')))
      WHERE org_id=$1 AND run_id=$2 AND session_id=$3 RETURNING run_id`,
    [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.sessionId, "session id"),
      count(input.inputTokens), count(input.cacheReadTokens), count(input.outputTokens),
      Number.isFinite(input.costUsd) && (input.costUsd ?? -1) >= 0 ? input.costUsd : null, input.model ?? null]);
  return rows.length === 1;
}

function definitionDeliveryFromRow(row: DefinitionDeliveryRow): AutomationDefinitionDelivery {
  return {
    orgId: row.org_id,
    deliveryId: row.delivery_id,
    runId: row.run_id,
    destination: destinationConfig(row.destination_snapshot),
    deliveryKey: row.delivery_key,
    status: row.status,
    attemptCount: row.attempt_count,
    claimedAt: row.claimed_at,
    settledAt: row.settled_at,
    receipt: row.receipt,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

/** The only delivery identity used for a destination's immutable run plan. */
export function automationDefinitionDeliveryKey(runId: string, destinationId: string): string {
  return `automation-definition:${required(runId, "run id")}:${required(destinationId, "destination id")}`;
}

function definitionFromStoredSnapshot(row: DefinitionRow): AutomationDefinitionRun["definition"] {
  const trigger = versionedConfig(row.trigger_config, "stored trigger");
  const destinations = Array.isArray(row.destinations) ? row.destinations.map(destinationConfig) : (() => { throw new Error("stored destinations are invalid"); })();
  return {
    orgId: row.org_id,
    automationId: row.agent_id,
    name: row.name,
    ...(row.description ? { description: row.description } : {}),
    ...(row.legacy_name ? { legacyName: row.legacy_name } : {}),
    owner: { principalId: row.owner_principal_id, clerkOrganizationId: row.owner_clerk_organization_id },
    standingInstructions: row.standing_instructions,
    trigger,
    destinations,
    model: row.model,
    titleGuidance: row.title_guidance,
    memory: row.memory,
    appRequirements: appRequirementsConfig(row.app_requirements),
    ...(row.github_targets == null ? {} : { githubTargets: validateAutomationGitHubTargets(row.github_targets) }),
    ...(row.connection_targets == null ? {} : { connectionTargets: validateAutomationConnectionTargets(row.connection_targets) }),
    ...(row.app_requirements_destinations === undefined ? {} : {
      appRequirementsDestinations: Array.isArray(row.app_requirements_destinations)
        ? row.app_requirements_destinations.map(destinationConfig)
        : (() => { throw new Error("stored app requirement destinations are invalid"); })()
    }),
    enabled: row.enabled,
    sharing: sharingConfig(row.sharing),
    avatarTone: agentAvatarTone(row.avatar_tone),
    avatarShape: agentAvatarShape(row.avatar_shape),
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

function definitionSnapshotForStorage(definition: AutomationDefinitionRun["definition"]): DefinitionSnapshot {
  return {
    name: definition.name,
    ...(definition.description ? { description: definition.description } : {}),
    ...(definition.legacyName ? { legacy_name: definition.legacyName } : {}),
    owner_principal_id: definition.owner.principalId,
    owner_clerk_organization_id: definition.owner.clerkOrganizationId,
    standing_instructions: definition.standingInstructions,
    trigger_config: definition.trigger,
    destinations: definition.destinations,
    model: definition.model,
    title_guidance: definition.titleGuidance,
    memory: definition.memory,
    app_requirements: appRequirementsConfig(definition.appRequirements),
    ...(definition.githubTargets === undefined ? {} : { github_targets: definition.githubTargets }),
    ...(definition.connectionTargets === undefined ? {} : { connection_targets: definition.connectionTargets }),
    ...(definition.appRequirementsDestinations === undefined ? {} : { app_requirements_destinations: definition.appRequirementsDestinations }),
    enabled: definition.enabled,
    sharing: definition.sharing,
    avatar_tone: definition.avatarTone,
    avatar_shape: definition.avatarShape,
    created_at: definition.createdAt,
    updated_at: definition.updatedAt
  };
}

async function hasDirectRunCapacity(client: PoolClient, orgId: string): Promise<boolean> {
  // Definitions are locked independently during admission, so a tenant-wide
  // fence prevents two different automations from both observing the final
  // available slot and exceeding the shared cap.
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [orgId]);
  const rows = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM automation_definition_runs
      WHERE org_id=$1 AND status IN ('queued','running')`,
    [orgId]
  );
  return Number(rows.rows[0]?.count ?? 0) < MAX_ACTIVE_DIRECT_AUTOMATION_RUNS;
}

function normalizedOccurrence(value: unknown): NormalizedAutomationOccurrence {
  if (!value || typeof value !== "object") throw new Error("occurrence is invalid");
  const occurrence = value as Partial<NormalizedAutomationOccurrence>;
  if (typeof occurrence.deliveryId !== "string" || typeof occurrence.source !== "string" || typeof occurrence.event !== "string" || typeof occurrence.occurredAt !== "string" || !("payload" in occurrence)) {
    throw new Error("occurrence is invalid");
  }
  const trustedEventId = occurrence.trustedEventId;
  if (trustedEventId !== undefined && typeof trustedEventId !== "string") throw new Error("occurrence trusted event id is invalid");
  return {
    deliveryId: required(occurrence.deliveryId, "delivery id"),
    source: required(occurrence.source, "occurrence source"),
    event: required(occurrence.event, "occurrence event"),
    occurredAt: required(occurrence.occurredAt, "occurrence timestamp"),
    payload: occurrence.payload,
    ...(trustedEventId === undefined ? {} : { trustedEventId: required(trustedEventId, "occurrence trusted event id") })
  };
}

function webhookEndpointFromRow(row: DefinitionWebhookEndpointRow): AutomationDefinitionWebhookEndpoint {
  return {
    orgId: row.org_id,
    endpointId: row.endpoint_id,
    automationId: row.agent_id,
    generation: Number(row.generation),
    publicRouteId: row.public_route_id,
    sealedSecret: row.sealed_secret,
    signatureScheme: row.signature_scheme,
    signingRequired: row.signing_required,
    state: row.state,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at)
  };
}

function opaqueWebhookRouteId(value: string): string {
  const routeId = required(value, "webhook public route id");
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(routeId)) throw new Error("webhook public route id is invalid");
  return routeId;
}

function webhookGeneration(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("webhook endpoint generation is invalid");
  return value;
}

function webhookSignatureMetadata(input: { signatureScheme: AutomationWebhookSignatureScheme; signingRequired: boolean }): Pick<AutomationDefinitionWebhookEndpoint, "signatureScheme" | "signingRequired"> {
  if (!AUTOMATION_WEBHOOK_SIGNATURE_SCHEMES.includes(input.signatureScheme)) throw new Error("webhook signature scheme is invalid");
  if (typeof input.signingRequired !== "boolean") throw new Error("webhook signing requirement is invalid");
  return input;
}

export function createAutomationAdapterRegistry(input: { triggers: AutomationAdapter[]; destinations: AutomationAdapter[] }): AutomationAdapterRegistry {
  const create = (adapters: AutomationAdapter[], label: string) => {
    const available = new Map<string, AutomationAdapter>();
    for (const adapter of adapters) {
      const key = adapterKey(adapter.type, adapter.version);
      if (available.has(key)) throw new Error(`duplicate ${label} adapter ${key}`);
      available.set(key, adapter);
    }
    return available;
  };
  const triggers = create(input.triggers, "trigger");
  const destinations = create(input.destinations, "destination");
  const validate = <T extends VersionedAutomationAdapterConfig>(available: Map<string, AutomationAdapter>, value: T, label: string): T => {
    const normalized = versionedConfig(value, label);
    const adapter = available.get(adapterKey(normalized.type, normalized.version));
    if (!adapter) throw new Error(`${label} adapter ${normalized.type} version ${normalized.version} is unavailable`);
    return { ...value, ...normalized, config: adapter.validate(normalized.config) };
  };
  return {
    validateTrigger: input => validate(triggers, input, "trigger"),
    validateDestination: input => ({ ...validate(destinations, input, "destination"), destinationId: required(input.destinationId, "destination id") }),
    supportsTrigger: input => triggers.has(adapterKey(input.type, input.version)),
    supportsDestination: input => destinations.has(adapterKey(input.type, input.version))
  };
}

async function validateDefinition(input: AutomationDefinitionInput, adapters: AutomationAdapterRegistry, authorizeOwner: AutomationDefinitionOwnerAuthorizer): Promise<Omit<AutomationDefinitionInput, "automationId"> & { automationId: string; enabled: boolean }> {
  if (input.description !== undefined && (!input.description.trim() || input.description.trim().length > 160)) {
    throw new Error("Agent job must be between 1 and 160 characters.");
  }
  if (input.githubTargets !== undefined && input.connectionTargets !== undefined) throw new Error("Use one connection target format.");
  const connectionTargets = input.connectionTargets === undefined ? undefined : validateAutomationConnectionTargets(input.connectionTargets);
  const githubTargets = connectionTargets === undefined ? input.githubTargets === undefined ? undefined : validateAutomationGitHubTargets(input.githubTargets)
    : legacyAutomationGitHubTargets(connectionTargets);
  const destinations = input.destinations.map(destination => adapters.validateDestination(destination));
  if (new Set(destinations.map(destination => destination.destinationId)).size !== destinations.length) throw new Error("destination ids must be unique");
  const definition = {
    ...input,
    orgId: required(input.orgId, "org id"),
    automationId: input.automationId ? required(input.automationId, "automation id") : randomUUID(),
    name: required(input.name, "name"),
    ...(input.description === undefined ? {} : { description: input.description.trim() }),
    owner: {
      principalId: required(input.owner.principalId, "owner principal id"),
      clerkOrganizationId: required(input.owner.clerkOrganizationId, "owner clerk organization id")
    },
    standingInstructions: input.standingInstructions.trim(),
    trigger: adapters.validateTrigger(input.trigger),
    destinations,
    model: required(input.model, "model"),
    titleGuidance: input.titleGuidance.trim(),
    memory: input.memory.trim(),
    appRequirements: input.appRequirements == null ? null : validateAutomationAppRequirements(input.appRequirements),
    ...(githubTargets === undefined ? {} : { githubTargets }),
    ...(connectionTargets === undefined ? {} : { connectionTargets }),
    ...(input.nextScheduleAt === undefined ? {} : { nextScheduleAt: validScheduleDate(input.nextScheduleAt, "next schedule occurrence") }),
    enabled: input.enabled ?? true
  };
  if (typeof definition.enabled !== "boolean") throw new Error("enabled is invalid");
  if (definition.appRequirements && definition.appRequirements.definitionHash !== automationAppRequirementsDefinitionHash(definition)) {
    throw new Error("app requirements do not match the agent definition");
  }
  await authorizeOwner({ orgId: definition.orgId, owner: definition.owner });
  return definition;
}

async function takenAgentNames(client: PoolClient, orgId: string, exceptId: string): Promise<string[]> {
  const rows = await client.query<{ name: string; legacy_name: string | null }>(
    "SELECT name,legacy_name FROM automation_definitions WHERE org_id=$1 AND agent_id<>$2", [orgId, exceptId]);
  return rows.rows.flatMap(row => row.legacy_name ? [row.name, row.legacy_name] : [row.name]);
}

export async function createAutomationDefinition(input: AutomationDefinitionInput, adapters: AutomationAdapterRegistry, authorizeOwner: AutomationDefinitionOwnerAuthorizer,
  options: { generateName?: boolean } = {}): Promise<AutomationDefinition> {
  const definition = await validateDefinition(input, adapters, authorizeOwner);
  return transaction(async client => {
    await requireAutomationAdmission(client, definition.orgId);
    // Creation and rename share a tenant lock so simultaneous requests cannot claim the same handle.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`agent-names:${definition.orgId}`]);
    const taken = await takenAgentNames(client, definition.orgId, definition.automationId);
    const name = options.generateName ? distinctiveAgentName(definition.description ?? definition.name, taken) : definition.name;
    if (definition.description && taken.some(other => agentNameKey(other) === agentNameKey(name))) {
      throw new Error("That agent name is already in use. Choose another name.");
    }
    const requirements = definition.appRequirements == null ? null : {
      ...definition.appRequirements, definitionHash: automationAppRequirementsDefinitionHash({ ...definition, name })
    };
    const rows = await client.query<DefinitionRow>(
    `INSERT INTO automation_definitions (org_id,agent_id,name,owner_principal_id,owner_clerk_organization_id,standing_instructions,trigger_config,destinations,model,title_guidance,memory,enabled,app_requirements,github_targets,connection_targets,description)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15::jsonb,$16) RETURNING *`,
    [definition.orgId, definition.automationId, name, definition.owner.principalId, definition.owner.clerkOrganizationId, definition.standingInstructions, JSON.stringify(definition.trigger), JSON.stringify(definition.destinations), definition.model, definition.titleGuidance, definition.memory, definition.enabled, requirements === null ? null : JSON.stringify(requirements), definition.githubTargets === undefined ? null : JSON.stringify(definition.githubTargets), definition.connectionTargets === undefined ? null : JSON.stringify(definition.connectionTargets), definition.description ?? ""]
  );
    return definitionFromRow(rows.rows[0]!, adapters);
  });
}

async function cancelQueuedDefinitionRuns(client: PoolClient, orgId: string, automationId: string): Promise<void> {
  await client.query(
    `UPDATE automation_definition_runs SET status='failed',finished_at=now(),error_code='automation_definition_changed',
      error_message='The agent configuration changed while this work was waiting. Review this event before retrying.'
     WHERE org_id=$1 AND agent_id=$2 AND status='queued'`, [orgId, automationId]
  );
}

export interface AutomationDefinitionUpdateOptions {
  /** Connector slugs whose recorded dependencies an explicit enable discards. */
  retiredIntegrations?: readonly string[];
}

export async function updateAutomationDefinition(input: AutomationDefinitionInput & { automationId: string }, adapters: AutomationAdapterRegistry, authorizeOwner: AutomationDefinitionOwnerAuthorizer, authorizeExisting?: (existing: AutomationDefinition) => Promise<void>,
  options: AutomationDefinitionUpdateOptions = {}): Promise<AutomationDefinition> {
  const definition = await validateDefinition(input, adapters, authorizeOwner);
  return transaction(async client => {
    await requireAutomationAdmission(client, definition.orgId);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`agent-names:${definition.orgId}`]);
    const existing = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [definition.orgId, definition.automationId]
    )).rows[0];
    if (!existing) throw new Error("agent definition not found");
    if (existing.owner_principal_id !== definition.owner.principalId || existing.owner_clerk_organization_id !== definition.owner.clerkOrganizationId) {
      throw new Error("agent definition owner cannot be changed");
    }
    const existingDefinition = definitionFromRow(existing, adapters);
    await authorizeExisting?.(existingDefinition);
    if (definition.trigger.type === "webhook") {
      const endpoint = (await client.query<{ signature_scheme: string }>(
        `SELECT signature_scheme FROM automation_definition_webhook_endpoints WHERE org_id=$1 AND agent_id=$2 AND state='active'`,
        [definition.orgId, definition.automationId])).rows[0];
      if (endpoint) validateAutomationGitHubWebhookFilters(definition.trigger, endpoint.signature_scheme);
    }
    const description = definition.description ?? existing.description ?? "";
    if (description && existing.name !== definition.name) {
      const taken = await takenAgentNames(client, definition.orgId, definition.automationId);
      if (taken.some(other => agentNameKey(other) === agentNameKey(definition.name))) {
        throw new Error("That agent name is already in use. Choose another name.");
      }
    }
    if (input.enabled === true) await clearAutomationDefinitionPause(client, definition.orgId, definition.automationId, options.retiredIntegrations);
    const requirementsChanged = existing.name !== definition.name
      || existing.standing_instructions !== definition.standingInstructions
      || existing.title_guidance !== definition.titleGuidance || existing.memory !== definition.memory
      || !isDeepStrictEqual(automationTriggerBehavior(existing.trigger_config), automationTriggerBehavior(definition.trigger))
      || !isDeepStrictEqual(existing.destinations, definition.destinations);
    const appRequirements = input.appRequirements === undefined
      ? requirementsChanged ? null : existingDefinition.appRequirements
      : definition.appRequirements;
    if (input.githubTargets !== undefined && existing.connection_targets != null) throw new Error("Use connectionTargets to update this agent's targets.");
    const connectionTargets = input.connectionTargets === undefined ? existing.connection_targets ?? null : definition.connectionTargets;
    const githubTargets = input.githubTargets === undefined && input.connectionTargets === undefined ? existing.github_targets ?? null : definition.githubTargets ?? null;
    const changed = requirementsChanged || existing.model !== definition.model
      || !isDeepStrictEqual(existing.github_targets ?? null, githubTargets)
      || !isDeepStrictEqual(existing.connection_targets ?? null, connectionTargets)
      || !isDeepStrictEqual(existingDefinition.appRequirements ?? null, appRequirements);
    if (changed) {
      await cancelQueuedDefinitionRuns(client, definition.orgId, definition.automationId);
    }
    const rows = await client.query<DefinitionRow>(
      `UPDATE automation_definitions SET name=$3,standing_instructions=$4,trigger_config=$5::jsonb,destinations=$6::jsonb,model=$7,title_guidance=$8,memory=$9,enabled=$10,app_requirements=$11::jsonb,github_targets=$12::jsonb,connection_targets=$13::jsonb,description=$14,updated_at=now()
       WHERE org_id=$1 AND agent_id=$2 RETURNING *`,
      [definition.orgId, definition.automationId, definition.name, definition.standingInstructions, JSON.stringify(definition.trigger), JSON.stringify(definition.destinations), definition.model, definition.titleGuidance, definition.memory, definition.enabled, appRequirements === null ? null : JSON.stringify(appRequirements), githubTargets === null ? null : JSON.stringify(githubTargets), connectionTargets == null ? null : JSON.stringify(connectionTargets), description]
    );
    if (definition.nextScheduleAt !== undefined && scheduleConfig(definitionFromRow(rows.rows[0]!, adapters)) !== null) {
      await client.query(
        `INSERT INTO automation_definition_schedule_state (org_id,agent_id,next_fire_at)
         VALUES ($1,$2,$3) ON CONFLICT (org_id,agent_id) DO UPDATE
         SET next_fire_at=EXCLUDED.next_fire_at,updated_at=now()`,
        [definition.orgId, definition.automationId, definition.nextScheduleAt]
      );
    }
    return definitionFromRow(rows.rows[0]!, adapters);
  });
}

/**
 * Records the sole definition mutation an unattended direct run may make. The
 * caller supplies its identity from verified session auth, never from model
 * input, and the run snapshot is checked so one automation cannot refine
 * another automation's definition.
 */
export async function refineAutomationDefinitionStandingInstructions(input: {
  orgId: string;
  automationId: string;
  runId: string;
  owner: AutomationDefinitionOwner;
  standingInstructions: string;
  appRequirements?: AutomationAppRequirements | null;
}): Promise<AutomationDefinitionInstructionRefinement | null> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  const runId = required(input.runId, "run id");
  const owner = {
    principalId: required(input.owner.principalId, "owner principal id"),
    clerkOrganizationId: required(input.owner.clerkOrganizationId, "owner clerk organization id")
  };
  const standingInstructions = input.standingInstructions.trim();
  if (standingInstructions.length > 20_000) throw new Error("standing instructions must be at most 20000 characters");
  const suppliedRequirements = input.appRequirements == null ? null : validateAutomationAppRequirements(input.appRequirements);
  return transaction(async client => {
    const definition = await lockDefinitionForRun(client, orgId, runId);
    const run = (await client.query<DefinitionRunRow>(
      `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 FOR UPDATE`,
      [orgId, runId]
    )).rows[0];
    if (!run || run.agent_id !== automationId || run.status !== "running") return null;
    const snapshot = definitionRunFromRow(run).definition;
    if (snapshot.owner.principalId !== owner.principalId || snapshot.owner.clerkOrganizationId !== owner.clerkOrganizationId) return null;
    if (!definition || definition.agent_id !== automationId || definition.owner_principal_id !== owner.principalId || definition.owner_clerk_organization_id !== owner.clerkOrganizationId) return null;
    // Do not let an older run overwrite a human edit made after this run's
    // immutable snapshot was created.
    if (definition.standing_instructions !== snapshot.standingInstructions) return null;
    if (suppliedRequirements && suppliedRequirements.definitionHash !== automationAppRequirementsDefinitionHash({
      ...definitionFromStoredSnapshot(definition), standingInstructions
    })) {
      throw new Error("app requirements do not match the agent definition");
    }
    const instructionsChanged = definition.standing_instructions !== standingInstructions;
    const appRequirements = input.appRequirements === undefined
      ? instructionsChanged ? null : appRequirementsConfig(definition.app_requirements)
      : suppliedRequirements;
    const rows = await client.query<{ refinement_id: string; created_at: Date }>(
      `INSERT INTO automation_definition_instruction_refinements
        (org_id,refinement_id,agent_id,run_id,previous_instructions,refined_instructions)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING refinement_id,created_at`,
      [orgId, randomUUID(), automationId, runId, definition.standing_instructions, standingInstructions]
    );
    await client.query(
      `UPDATE automation_definitions SET standing_instructions=$3,app_requirements=$4::jsonb,updated_at=now()
        WHERE org_id=$1 AND agent_id=$2`,
      [orgId, automationId, standingInstructions, appRequirements === null ? null : JSON.stringify(appRequirements)]
    );
    // Self-refinement applies to future occurrences. Accepted runs keep their
    // immutable snapshots; owner edits still invalidate queued work separately.
    return {
      orgId,
      refinementId: rows.rows[0]!.refinement_id,
      automationId,
      runId,
      previousInstructions: definition.standing_instructions,
      refinedInstructions: standingInstructions,
      createdAt: rows.rows[0]!.created_at
    };
  });
}

/** Stops the affected run and future occurrences when its creator loses access. */
export async function failAutomationDefinitionRunForUnavailableOwner(input: {
  orgId: string;
  automationId: string;
  runId: string;
  owner: AutomationDefinitionOwner;
}): Promise<boolean> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  const runId = required(input.runId, "run id");
  return transaction(async client => {
    await lockDefinitionForRun(client, orgId, runId);
    const run = (await client.query<DefinitionRunRow>(
      `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 AND agent_id=$3 FOR UPDATE`,
      [orgId, runId, automationId]
    )).rows[0];
    if (!run || !["queued", "running"].includes(run.status)) return false;
    const snapshot = definitionRunFromRow(run).definition.owner;
    if (snapshot.principalId !== input.owner.principalId || snapshot.clerkOrganizationId !== input.owner.clerkOrganizationId) return false;
    await client.query(
      `UPDATE automation_definition_runs
          SET status='failed',finished_at=now(),error_code='automation_owner_membership_revoked',
              error_message='The automation creator no longer belongs to this organization.'
        WHERE org_id=$1 AND run_id=$2`,
      [orgId, runId]
    );
    await client.query(
      `UPDATE automation_definitions SET enabled=false,updated_at=now()
        WHERE org_id=$1 AND agent_id=$2
          AND owner_principal_id=$3 AND owner_clerk_organization_id=$4`,
      [orgId, automationId, input.owner.principalId, input.owner.clerkOrganizationId]
    );
    await recordAutomationDefinitionRunOutcome(client, {
      orgId,
      automationId,
      runId,
      status: "failed",
      errorCode: "automation_owner_membership_revoked"
    });
    return true;
  });
}

export async function getAutomationDefinition(orgId: string, automationId: string, adapters: AutomationAdapterRegistry): Promise<AutomationDefinition | null> {
  const rows = await query<DefinitionRow>(`SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2`, [required(orgId, "org id"), required(automationId, "automation id")]);
  if (!rows[0]) return null;
  return { ...definitionFromRow(rows[0], adapters), health: (await automationDefinitionHealthSummaries(orgId, [automationId])).get(automationId) };
}

/** Each definition's name by its id, for labels that need nothing else about it. */
export async function listAutomationDefinitionNames(orgId: string): Promise<Map<string, string>> {
  const rows = await query<{ agent_id: string; name: string }>(
    "SELECT agent_id, name FROM automation_definitions WHERE org_id=$1",
    [required(orgId, "org id")]
  );
  return new Map(rows.map(row => [row.agent_id, row.name]));
}

export async function listAutomationDefinitions(orgId: string, adapters: AutomationAdapterRegistry): Promise<AutomationDefinition[]> {
  const rows = await query<DefinitionRow>(
    `SELECT * FROM automation_definitions WHERE org_id=$1 ORDER BY created_at,agent_id`,
    [required(orgId, "org id")]
  );
  const health = await automationDefinitionHealthSummaries(orgId, rows.map(row => row.agent_id));
  return rows.map(row => ({ ...definitionFromRow(row, adapters), health: health.get(row.agent_id) }));
}

/**
 * Replaces who besides the owner may edit and save a definition. Deletion is
 * never granted: that stays with the owner. Ownership cannot change, so the
 * caller-side owner check before this write needs no lock here.
 */
export async function setAutomationDefinitionSharing(
  orgId: string,
  automationId: string,
  sharing: AutomationDefinitionSharing,
  adapters: AutomationAdapterRegistry
): Promise<AutomationDefinition | null> {
  return transaction(async client => {
    await requireAutomationAdmission(client, required(orgId, "org id"));
    const rows = await client.query<DefinitionRow>(
    `UPDATE automation_definitions SET sharing=$3::jsonb,updated_at=now()
       WHERE org_id=$1 AND agent_id=$2 RETURNING *`,
    [required(orgId, "org id"), required(automationId, "automation id"), JSON.stringify({ editors: sharing.editors, orgWide: sharing.orgWide })]
  );
    return rows.rows[0] ? definitionFromRow(rows.rows[0], adapters) : null;
  });
}

/**
 * Changes only an agent's name. A name is cosmetic, so saved app account
 * choices stay (rehashed when they matched the old definition) and queued work
 * keeps waiting, unlike a full update.
 */
export async function renameAutomationDefinition(
  input: { orgId: string; automationId: string; name: string },
  adapters: AutomationAdapterRegistry,
  authorizeExisting: (existing: AutomationDefinition) => Promise<void>
): Promise<AutomationDefinition> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  const name = required(input.name, "name");
  const renamed = await transaction(async client => {
    await requireAutomationAdmission(client, orgId);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`agent-names:${orgId}`]);
    const existing = (await client.query<DefinitionRow>(
      "SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE", [orgId, automationId]
    )).rows[0];
    if (!existing) throw new Error("agent definition not found");
    const existingDefinition = definitionFromRow(existing, adapters);
    await authorizeExisting(existingDefinition);
    if (existing.description && existing.name !== name) {
      const taken = await takenAgentNames(client, orgId, automationId);
      if (taken.some(other => agentNameKey(other) === agentNameKey(name))) {
        throw new Error("That agent name is already in use. Choose another name.");
      }
    }
    const requirements = existingDefinition.appRequirements;
    const appRequirements = requirements && requirements.definitionHash === automationAppRequirementsDefinitionHash(existingDefinition)
      ? { ...requirements, definitionHash: automationAppRequirementsDefinitionHash({ ...existingDefinition, name }) }
      : requirements;
    const rows = await client.query<DefinitionRow>(
      `UPDATE automation_definitions SET name=$3,app_requirements=$4::jsonb,updated_at=now()
       WHERE org_id=$1 AND agent_id=$2 RETURNING *`,
      [orgId, automationId, name, appRequirements == null ? null : JSON.stringify(appRequirements)]
    );
    return definitionFromRow(rows.rows[0]!, adapters);
  });
  return { ...renamed, health: (await automationDefinitionHealthSummaries(orgId, [automationId])).get(automationId) };
}

/** Changes only an agent's colour or character, which every reply, mention and Slack icon of it then shows. */
export async function setAutomationDefinitionAvatar(
  input: { orgId: string; automationId: string; avatarTone?: AgentAvatarTone; avatarShape?: AgentAvatarShape },
  adapters: AutomationAdapterRegistry,
  authorizeExisting: (existing: AutomationDefinition) => Promise<void>
): Promise<AutomationDefinition> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  if (input.avatarTone === undefined && input.avatarShape === undefined) throw new Error("avatar change is empty");
  const avatarTone = input.avatarTone === undefined ? null : agentAvatarTone(input.avatarTone);
  if (input.avatarShape !== undefined && !isAgentAvatarShape(input.avatarShape)) throw new Error("avatar shape is invalid");
  const avatarShape = input.avatarShape ?? null;
  const saved = await transaction(async client => {
    await requireAutomationAdmission(client, orgId);
    const existing = (await client.query<DefinitionRow>(
      "SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE", [orgId, automationId]
    )).rows[0];
    if (!existing) throw new Error("agent definition not found");
    await authorizeExisting(definitionFromRow(existing, adapters));
    if ((avatarTone ?? existing.avatar_tone) === existing.avatar_tone
      && (avatarShape ?? existing.avatar_shape) === existing.avatar_shape) return definitionFromRow(existing, adapters);
    const rows = await client.query<DefinitionRow>(
      // A look is not an edit of the task, so updated_at stays and in-flight runs are not made stale.
      `UPDATE automation_definitions SET avatar_tone=COALESCE($3,avatar_tone), avatar_shape=COALESCE($4,avatar_shape)
        WHERE org_id=$1 AND agent_id=$2 RETURNING *`,
      [orgId, automationId, avatarTone, avatarShape]
    );
    return definitionFromRow(rows.rows[0]!, adapters);
  });
  return { ...saved, health: (await automationDefinitionHealthSummaries(orgId, [automationId])).get(automationId) };
}

/** Removes one principal from every editor list; grants to others stand. */
export async function removeAutomationDefinitionEditor(orgId: string, principalId: string): Promise<number> {
  const rows = await query<{ agent_id: string }>(
    `UPDATE automation_definitions
        SET sharing = jsonb_set(sharing, '{editors}',
              COALESCE((SELECT jsonb_agg(value) FROM jsonb_array_elements_text(sharing->'editors') AS value WHERE value <> $2), '[]'::jsonb)),
            updated_at = now()
      WHERE org_id=$1 AND sharing->'editors' ? $2
      RETURNING agent_id`,
    [required(orgId, "org id"), required(principalId, "editor principal id")]
  );
  return rows.length;
}

/**
 * Removes only the mutable definition and future trigger registrations. Runs
 * keep their snapshots, receipts, and delivery outcomes without a definition
 * foreign key, while webhook rows are retained as retired audit records.
 */
export async function deleteAutomationDefinition(orgId: string, automationId: string): Promise<AutomationDefinitionWebhookEndpoint[]> {
  const tenantId = required(orgId, "org id");
  const id = required(automationId, "automation id");
  return transaction(async client => {
    await requireAutomationAdmission(client, tenantId);
    const definition = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [tenantId, id]
    )).rows[0];
    if (!definition) return [];
    const endpoints = await client.query<DefinitionWebhookEndpointRow>(
      `UPDATE automation_definition_webhook_endpoints SET state='retired',updated_at=now()
        WHERE org_id=$1 AND agent_id=$2 AND state IN ('active','disabled') RETURNING *`,
      [tenantId, id]
    );
    await client.query(
      `UPDATE automation_definition_runs
          SET status='failed',finished_at=now(),error_code='automation_definition_deleted',
              error_message='The automation definition was deleted before this run completed.'
        WHERE org_id=$1 AND agent_id=$2 AND status IN ('queued','running')`,
      [tenantId, id]
    );
    // Past runs keep who could see the agent when it was deleted, not the
    // sharing each run copied when it started.
    await client.query(
      `UPDATE automation_definition_runs SET definition_snapshot=jsonb_set(definition_snapshot,'{deleted_agent_sharing}',$3::jsonb)
        WHERE org_id=$1 AND agent_id=$2`,
      [tenantId, id, JSON.stringify(sharingConfig(definition.sharing))]
    );
    await client.query(`DELETE FROM automation_definitions WHERE org_id=$1 AND agent_id=$2`, [tenantId, id]);
    return endpoints.rows.map(webhookEndpointFromRow);
  });
}

function isWebhookDefinition(definition: AutomationDefinition): boolean {
  return definition.trigger.type === "webhook";
}

/**
 * Registers the one active public endpoint for a direct webhook definition.
 * The caller supplies a sealed value produced outside memory. This module never
 * opens, derives, or copies that value into definitions, runs, or event rows.
 */
export async function createAutomationDefinitionWebhookEndpoint(
  input: {
    orgId: string;
    automationId: string;
    endpointId?: string;
    generation?: number;
    publicRouteId: string;
    sealedSecret: string;
    signatureScheme: AutomationWebhookSignatureScheme;
    signingRequired: boolean;
  },
  adapters: AutomationAdapterRegistry,
  authorizeOwner: AutomationDefinitionOwnerAuthorizer
): Promise<AutomationDefinitionWebhookEndpoint> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  const endpointId = input.endpointId ? required(input.endpointId, "webhook endpoint id") : randomUUID();
  const generation = webhookGeneration(input.generation ?? 1);
  const publicRouteId = opaqueWebhookRouteId(input.publicRouteId);
  const sealedSecret = required(input.sealedSecret, "webhook sealed secret");
  const signature = webhookSignatureMetadata(input);
  return transaction(async client => {
    await requireAutomationAdmission(client, orgId);
    const definitionRow = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [orgId, automationId]
    )).rows[0];
    if (!definitionRow) throw new Error("agent definition not found");
    const definition = definitionFromRow(definitionRow, adapters);
    if (!isWebhookDefinition(definition)) throw new Error("agent definition trigger is not a webhook");
    validateAutomationGitHubWebhookFilters(definition.trigger, signature.signatureScheme);
    await authorizeOwner({ orgId: definition.orgId, owner: definition.owner });
    const rows = await client.query<DefinitionWebhookEndpointRow>(
      `INSERT INTO automation_definition_webhook_endpoints
        (org_id,endpoint_id,agent_id,generation,public_route_id,sealed_secret,signature_scheme,signing_required,state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active') RETURNING *`,
      [orgId, endpointId, automationId, generation, publicRouteId, sealedSecret, signature.signatureScheme, signature.signingRequired]
    );
    return webhookEndpointFromRow(rows.rows[0]!);
  });
}

/**
 * Turns signature checks on or off for an agent's active webhook endpoint and
 * replaces its secret. The endpoint keeps its id and public route, so senders
 * keep their URL; the generation moves forward so a route published for the
 * old secret no longer matches. The caller republishes the route.
 */
export async function setAutomationDefinitionWebhookSigning(
  input: { orgId: string; automationId: string; sealedSecret: string; signingRequired: boolean; signatureScheme?: AutomationWebhookSignatureScheme },
  adapters: AutomationAdapterRegistry,
  authorizeOwner: AutomationDefinitionOwnerAuthorizer
): Promise<AutomationDefinitionWebhookEndpoint | null> {
  const orgId = required(input.orgId, "org id");
  const automationId = required(input.automationId, "automation id");
  const sealedSecret = required(input.sealedSecret, "webhook sealed secret");
  const signature = webhookSignatureMetadata({ signatureScheme: input.signatureScheme ?? "puffle-hmac", signingRequired: input.signingRequired === true });
  return transaction(async client => {
    await requireAutomationAdmission(client, orgId);
    const definitionRow = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [orgId, automationId]
    )).rows[0];
    if (!definitionRow) return null;
    const definition = definitionFromRow(definitionRow, adapters);
    if (!isWebhookDefinition(definition)) throw new Error("agent definition trigger is not a webhook");
    validateAutomationGitHubWebhookFilters(definition.trigger, signature.signatureScheme);
    await authorizeOwner({ orgId: definition.orgId, owner: definition.owner });
    const rows = await client.query<DefinitionWebhookEndpointRow>(
      `UPDATE automation_definition_webhook_endpoints
          SET generation=generation+1,sealed_secret=$3,signature_scheme=$5,signing_required=$4,updated_at=now()
        WHERE org_id=$1 AND agent_id=$2 AND state='active' RETURNING *`,
      [orgId, automationId, sealedSecret, signature.signingRequired, signature.signatureScheme]
    );
    return rows.rows[0] ? webhookEndpointFromRow(rows.rows[0]) : null;
  });
}

/**
 * Reads endpoint signing metadata inside an already selected tenant database.
 * The public route is resolved in the control plane first, then the runtime
 * calls this with the route's tenant, endpoint, and generation.
 */
export async function getActiveAutomationDefinitionWebhookEndpoint(input: { orgId: string; endpointId: string; generation: number }): Promise<AutomationDefinitionWebhookEndpoint | null> {
  const rows = await query<DefinitionWebhookEndpointRow>(
    `SELECT * FROM automation_definition_webhook_endpoints
      WHERE org_id=$1 AND endpoint_id=$2 AND generation=$3 AND state='active'`,
    [required(input.orgId, "org id"), required(input.endpointId, "webhook endpoint id"), webhookGeneration(input.generation)]
  );
  return rows[0] ? webhookEndpointFromRow(rows[0]) : null;
}

/** Returns the owner-scoped active endpoint for direct webhook reconciliation. */
export async function getActiveAutomationDefinitionWebhookEndpointForAutomation(orgId: string, automationId: string): Promise<AutomationDefinitionWebhookEndpoint | null> {
  const rows = await query<DefinitionWebhookEndpointRow>(
    `SELECT * FROM automation_definition_webhook_endpoints
      WHERE org_id=$1 AND agent_id=$2 AND state='active'`,
    [required(orgId, "org id"), required(automationId, "automation id")]
  );
  return rows[0] ? webhookEndpointFromRow(rows[0]) : null;
}

/**
 * Atomically stores raw webhook data and admits a sanitized occurrence. A
 * duplicate returns no existing run so public webhook callers cannot discover
 * session or run identifiers through transport redelivery.
 */
/**
 * Whether a delivery is one the agent's link trigger starts on: its event name
 * (the sender's X-GitHub-Event, or a Linear body's signed type) is among the trigger's
 * `events`, and the body's top-level `action` among its `actions`. A trigger
 * without either list starts on every delivery. An ignored event used to cost
 * a whole model turn and held the agent's queue during bursts.
 */
export function webhookDeliveryStartsAgent(config: unknown, occurrence: { event: string; payload: unknown }): boolean {
  const value = config !== null && typeof config === "object" ? config as { events?: unknown; actions?: unknown } : {};
  const listed = (list: unknown): string[] | null => Array.isArray(list) && list.length > 0
    ? list.filter((item): item is string => typeof item === "string") : null;
  const events = listed(value.events);
  if (events !== null && !events.includes(occurrence.event.toLowerCase())) return false;
  const actions = listed(value.actions);
  if (actions !== null) {
    const action = occurrence.payload !== null && typeof occurrence.payload === "object"
      ? (occurrence.payload as { action?: unknown }).action : undefined;
    if (typeof action !== "string" || !actions.includes(action.toLowerCase())) return false;
  }
  return true;
}

export async function admitAutomationDefinitionWebhookOccurrence(
  input: {
    orgId: string;
    endpointId: string;
    generation: number;
    occurrence: NormalizedAutomationOccurrence;
    rawPayload: unknown;
  },
  adapters: AutomationAdapterRegistry
): Promise<{ kind: "accepted"; run: AutomationDefinitionRun } | { kind: "duplicate" } | { kind: "capacity" } | { kind: "ineligible" } | { kind: "frozen" } | { kind: "filtered" } | { kind: "stale" }> {
  const orgId = required(input.orgId, "org id");
  const endpointId = required(input.endpointId, "webhook endpoint id");
  const generation = webhookGeneration(input.generation);
  const occurrence = normalizedOccurrence(input.occurrence);
  if (occurrence.source !== "webhook") throw new Error("webhook occurrence source is invalid");
  if (!("rawPayload" in input) || input.rawPayload === undefined) throw new Error("webhook raw payload is invalid");
  let rawPayload: string;
  try {
    rawPayload = JSON.stringify(input.rawPayload);
  } catch {
    throw new Error("webhook raw payload is invalid");
  }
  if (rawPayload === undefined) throw new Error("webhook raw payload is invalid");
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, orgId)) return { kind: "frozen" };
    const endpointRow = (await client.query<DefinitionWebhookEndpointRow>(
      `SELECT * FROM automation_definition_webhook_endpoints WHERE org_id=$1 AND endpoint_id=$2 FOR UPDATE`,
      [orgId, endpointId]
    )).rows[0];
    if (!endpointRow || endpointRow.state !== "active") return { kind: "ineligible" };
    // Verification happened before this transaction. Recheck its exact signing
    // generation under the endpoint lock before storing any receipt or run.
    if (Number(endpointRow.generation) !== generation) return { kind: "stale" };
    const definitionRow = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [orgId, endpointRow.agent_id]
    )).rows[0];
    if (!definitionRow) return { kind: "ineligible" };
    const definition = definitionFromRow(definitionRow, adapters);
    if (!definition.enabled || !isWebhookDefinition(definition)) return { kind: "ineligible" };
    // GitHub signs no delivery id or timestamp. A captured body remains a
    // replay even after history retention or an owner changes the filter.
    const githubBodyReplay = endpointRow.signing_required && endpointRow.signature_scheme === "github";
    await client.query(`WITH pruned AS (
      DELETE FROM automation_definition_filtered_deliveries WHERE org_id=$1 AND agent_id=$2
        AND received_at < now()-CASE WHEN $3::boolean THEN interval '5 minutes' ELSE interval '30 days' END
      RETURNING delivery_id
    ) INSERT INTO automation_definition_webhook_body_receipts (org_id,agent_id,delivery_id)
      SELECT $1,$2,delivery_id FROM pruned WHERE $3::boolean ON CONFLICT DO NOTHING`,
    [orgId, definition.automationId, githubBodyReplay]);
    // A delivery seen before is a duplicate whatever event name it carries now:
    // the name is not signed, so the filter must not get a second look at it.
    const existing = await client.query<{ run_id: string }>(
      githubBodyReplay ? `SELECT event_id AS run_id FROM automation_definition_webhook_events
        WHERE org_id=$1 AND agent_id=$2 AND split_part(delivery_id,':admission-',1)=$3
       UNION ALL SELECT delivery_id FROM automation_definition_webhook_body_receipts WHERE org_id=$1 AND agent_id=$2 AND delivery_id=$3
       UNION ALL SELECT delivery_id FROM automation_definition_filtered_deliveries WHERE org_id=$1 AND agent_id=$2 AND delivery_id=$3
       LIMIT 1` : `SELECT run_id FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2 AND occurrence->>'deliveryId'=$3
       UNION ALL SELECT delivery_id FROM automation_definition_filtered_deliveries WHERE org_id=$1 AND agent_id=$2 AND delivery_id=$3
       LIMIT 1`,
      [definition.orgId, definition.automationId, occurrence.deliveryId]
    );
    if (existing.rows[0]) return { kind: "duplicate" };
    if (!webhookDeliveryStartsAgent(definition.trigger.config, occurrence)) {
      if (githubBodyReplay) await client.query(
        `INSERT INTO automation_definition_webhook_body_receipts (org_id,agent_id,delivery_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [orgId, definition.automationId, occurrence.deliveryId]
      );
      await client.query(
        `INSERT INTO automation_definition_filtered_deliveries (org_id,agent_id,delivery_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [definition.orgId, definition.automationId, occurrence.deliveryId]
      );
      // Bound filtered-event storage even under a continuous signed burst.
      await client.query(`WITH pruned AS (
        DELETE FROM automation_definition_filtered_deliveries WHERE org_id=$1 AND agent_id=$2
          AND delivery_id IN (SELECT delivery_id FROM automation_definition_filtered_deliveries
            WHERE org_id=$1 AND agent_id=$2 ORDER BY received_at DESC,delivery_id DESC OFFSET 1000)
        RETURNING delivery_id
      ) INSERT INTO automation_definition_webhook_body_receipts (org_id,agent_id,delivery_id)
        SELECT $1,$2,delivery_id FROM pruned WHERE $3::boolean ON CONFLICT DO NOTHING`,
      [orgId, definition.automationId, githubBodyReplay]);
      return { kind: "filtered" };
    }
    const waiting = (await client.query<{ count: string }>(
      `SELECT count(*) FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2 AND status='queued'`,
      [definition.orgId, definition.automationId]
    )).rows[0]!;
    if (Number(waiting.count) >= 100) return { kind: "capacity" };
    if (!await hasDirectRunCapacity(client, definition.orgId)) return { kind: "capacity" };
    const eventId = randomUUID();
    await client.query(
      `INSERT INTO automation_definition_webhook_events (org_id,event_id,endpoint_id,agent_id,delivery_id,raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [definition.orgId, eventId, endpointId, definition.automationId, occurrence.deliveryId, rawPayload]
    );
    const storedOccurrence: NormalizedAutomationOccurrence = { ...occurrence, trustedEventId: eventId };
    const inserted = await client.query<DefinitionRunRow>(
      `INSERT INTO automation_definition_runs (org_id,run_id,agent_id,definition_snapshot,occurrence)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb) RETURNING *`,
      [definition.orgId, randomUUID(), definition.automationId, JSON.stringify(definitionSnapshotForStorage(definition)), JSON.stringify(storedOccurrence)]
    );
    return { kind: "accepted", run: definitionRunFromRow(inserted.rows[0]!) };
  });
}

export async function listAutomationDefinitionRuns(orgId: string, automationId: string, limit = 50): Promise<AutomationDefinitionRun[]> {
  return (await listAutomationDefinitionRunPage(orgId, automationId, { limit })).runs;
}

/** Origin-chat receipts come from the immutable delivery plan, never browser state. */
export async function listChatAgentInvocations(orgId: string, chatSessionId: string): Promise<Array<{
  runId: string; automationId: string; agentName: string; requestTurnId: string; originSessionId: string;
  state: "working" | "needs_person" | "completed" | "failed"; result: string | null;
  permission: { sessionId: string; callId: string; requestId: string } | null;
}>> {
  const rows = await query<{ run_id: string; agent_id: string; name: string; delivery_id: string;
    status: string; waiting: boolean; final_output: string | null;
    origin_session: string; permission_session: string | null; permission_call: string | null; permission_request: string | null }>(
    `SELECT r.run_id,r.agent_id,r.definition_snapshot->>'name' AS name,
      r.occurrence->>'deliveryId' AS delivery_id,r.status,COALESCE(r.final_output,r.partial_output) AS final_output,
      (r.access_wait_execution_id IS NOT NULL OR r.error_code IN ('input_requested','authorization_required')) AS waiting
      ,permission.approval_session_id AS permission_session,permission.approval_call_id AS permission_call,
      permission.approval_request_id AS permission_request,origin.origin_session
     FROM automation_definition_runs r
     JOIN LATERAL (SELECT destination#>>'{config,target}' AS origin_session
       FROM jsonb_array_elements(r.definition_snapshot->'destinations') destination
       WHERE destination->>'type'='chat' AND destination->>'version'='1'
         AND (destination#>>'{config,target}'=$2 OR EXISTS (
           SELECT 1 FROM console_chats chat WHERE chat.org_id=$1 AND chat.session_id=$2
             AND chat.prior_session_ids ? (destination#>>'{config,target}'))) LIMIT 1) origin ON true
     LEFT JOIN LATERAL (SELECT e.approval_session_id,e.approval_call_id,e.approval_request_id
       FROM executor_runs e WHERE e.org_id=r.org_id AND e.source_session_id=r.session_id
         AND e.execution_id=r.access_wait_execution_id AND e.fixed_operation IS NOT NULL
         AND e.approval_cancelled_at IS NULL AND e.approval_decision IS NULL AND e.renewal_call_id IS NULL
         AND e.state IN ('awaiting_approval','declined') ORDER BY e.started_at DESC LIMIT 1) permission ON true
     WHERE r.org_id=$1 AND r.occurrence->>'source'='agent-mention'
     ORDER BY r.created_at DESC,r.run_id DESC LIMIT 100`,
    [required(orgId, "org id"), required(chatSessionId, "chat session id")]
  );
  return rows.map(row => ({ runId: row.run_id, automationId: row.agent_id, agentName: row.name,
    requestTurnId: `chat-mention-request:${row.delivery_id}`, originSessionId: row.origin_session,
    state: row.status === "failed" ? "failed" : row.status === "completed" ? "completed" : row.waiting ? "needs_person" : "working",
    result: row.final_output,
    permission: row.status === "running" && row.permission_session && row.permission_call && row.permission_request
      ? { sessionId: row.permission_session, callId: row.permission_call, requestId: row.permission_request } : null }));
}

export async function recordAutomationDefinitionModelNotice(input: { orgId: string; runId: string; leaseToken: string; message: string }): Promise<boolean> {
  return (await query(
    `UPDATE automation_definition_runs SET model_notice=$4
     WHERE org_id=$1 AND run_id=$2 AND lease_token=$3 AND status='running'
     RETURNING run_id`, [input.orgId, input.runId, input.leaseToken, input.message]
  )).length > 0;
}

/** Public progress only, fenced to the same run and lease as the final report. */
export async function recordAutomationDefinitionPartialOutput(input: { orgId: string; runId: string; leaseToken: string; message: string }): Promise<boolean> {
  return (await query(`UPDATE automation_definition_runs SET partial_output=$4
    WHERE org_id=$1 AND run_id=$2 AND lease_token=$3 AND status='running'
      AND occurrence->>'source'='agent-mention' RETURNING run_id`,
  [input.orgId, input.runId, input.leaseToken, input.message.slice(0, 100_000)])).length > 0;
}

export async function listAutomationDefinitionDeliveries(orgId: string, runId: string): Promise<AutomationDefinitionDelivery[]> {
  const rows = await query<DefinitionDeliveryRow>(
    `SELECT * FROM automation_definition_deliveries
      WHERE org_id=$1 AND run_id=$2 ORDER BY created_at,destination_snapshot->>'destinationId',delivery_id`,
    [required(orgId, "org id"), required(runId, "run id")]
  );
  return rows.map(definitionDeliveryFromRow);
}

export async function findAutomationDefinitionSlackReplyTargets(input: {
  orgId: string;
  workspace: string;
  target: string;
  targetAliases?: string[];
  threadTs: string;
  fileIds?: string[];
}): Promise<Array<{ automationId: string; destinationId: string }>> {
  const receipts = [input.threadTs, `${input.target}:${input.threadTs}`];
  if (input.fileIds?.length) {
    const original = input.fileIds.join(",");
    const sorted = [...input.fileIds].sort().join(",");
    receipts.push(original, sorted, `${input.target}:${original}`, `${input.target}:${sorted}`);
  }
  const rows = await query<{ agent_id: string; destination_id: string }>(
    `SELECT DISTINCT r.agent_id,d.destination_snapshot->>'destinationId' AS destination_id
       FROM automation_definition_deliveries d
       JOIN automation_definition_runs r ON r.org_id=d.org_id AND r.run_id=d.run_id
      WHERE d.org_id=$1 AND d.status='delivered'
        AND d.destination_snapshot->>'type'='slack'
        AND d.destination_snapshot->>'version'='1'
        AND d.destination_snapshot#>>'{config,workspace}'=$2
        AND d.destination_snapshot#>>'{config,connection}' IS NULL
        AND d.destination_snapshot#>>'{config,target}'=ANY($3::text[])
        AND COALESCE(d.destination_snapshot#>>'{config,threadTs}',d.receipt)=ANY($4::text[])`,
    [required(input.orgId, "org id"), required(input.workspace, "workspace"), [input.target, ...input.targetAliases ?? []], receipts]
  );
  return rows.map(row => ({ automationId: row.agent_id, destinationId: row.destination_id }));
}

export async function hasAutomationDefinitionSlackFileDeliveries(input: {
  orgId: string;
  workspace: string;
  target: string;
  targetAliases?: string[];
}): Promise<boolean> {
  const rows = await query<{ present: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM automation_definition_deliveries
        WHERE org_id=$1 AND status='delivered'
          AND destination_snapshot->>'type'='slack'
          AND destination_snapshot->>'version'='1'
          AND destination_snapshot#>>'{config,workspace}'=$2
          AND destination_snapshot#>>'{config,connection}' IS NULL
          AND destination_snapshot#>>'{config,target}'=ANY($3::text[])
          AND receipt ~ '^([CDGU][A-Z0-9]+:)?F[A-Z0-9]+(,F[A-Z0-9]+)*$'
     ) AS present`,
    [required(input.orgId, "org id"), required(input.workspace, "workspace"), [input.target, ...input.targetAliases ?? []]]
  );
  return rows[0]?.present === true;
}

/** Settled results with unclaimed fan-out work, safe to resume after a crash or sibling delivery failure. */
export async function listAutomationDefinitionRunsWithPendingDeliveries(orgId: string, limit = 25): Promise<AutomationDefinitionRun[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("direct pending delivery limit must be between 1 and 100");
  const rows = await query<DefinitionRunRow>(
    `SELECT * FROM automation_definition_runs r
      WHERE r.org_id=$1 AND r.status IN ('completed','failed')
        AND EXISTS (SELECT 1 FROM automation_definition_deliveries d WHERE d.org_id=r.org_id AND d.run_id=r.run_id AND d.status='pending')
      ORDER BY (SELECT min(d.updated_at) FROM automation_definition_deliveries d
        WHERE d.org_id=r.org_id AND d.run_id=r.run_id AND d.status='pending'),r.run_id LIMIT $2`,
    [required(orgId, "org id"), limit]
  );
  return definitionRunsWithDeliveries(rows);
}

async function definitionRunWithDeliveries(row: DefinitionRunRow): Promise<AutomationDefinitionRun> {
  return definitionRunFromRow(row, await listAutomationDefinitionDeliveries(row.org_id, row.run_id));
}

export async function findChatAgentInvocation(orgId: string, sessionId: string, deliveryId: string): Promise<{
  runId: string; automationId: string; agentName: string;
} | null> {
  const rows = await query<{ runId: string; automationId: string; agentName: string }>(
    `SELECT run_id AS "runId",agent_id AS "automationId",definition_snapshot->>'name' AS "agentName"
       FROM automation_definition_runs
      WHERE org_id=$1 AND occurrence->>'source'='agent-mention' AND occurrence->>'deliveryId'=$2
        AND definition_snapshot->'destinations' @> $3::jsonb
      ORDER BY created_at,run_id LIMIT 1`,
    [required(orgId, "org id"), required(deliveryId, "delivery id"),
      JSON.stringify([{ type: "chat", version: 1, config: { target: required(sessionId, "session id") } }])]
  );
  return rows[0] ?? null;
}

export async function listPendingChatAgentRuns(orgId: string, sessionId: string): Promise<Array<{
  runId: string; automationId: string; agentName: string;
}>> {
  return query(
    `SELECT r.run_id AS "runId",r.agent_id AS "automationId",r.definition_snapshot->>'name' AS "agentName"
       FROM automation_definition_runs r
      WHERE r.org_id=$1 AND r.occurrence->>'source'='agent-mention'
        AND r.definition_snapshot->'destinations' @> $2::jsonb
        AND (r.status IN ('queued','running') OR EXISTS (
          SELECT 1 FROM automation_definition_deliveries d
           WHERE d.org_id=r.org_id AND d.run_id=r.run_id
             AND d.destination_snapshot->>'type'='chat'
             AND d.destination_snapshot#>>'{config,target}'=$3 AND d.status IN ('pending','claimed')
        ))
      ORDER BY r.created_at,r.run_id`,
    [required(orgId, "org id"), JSON.stringify([{ type: "chat", version: 1, config: { target: required(sessionId, "session id") } }]), sessionId]
  );
}

/** Many runs' deliveries in one read per organization instead of one read per run. */
async function definitionRunsWithDeliveries(rows: readonly DefinitionRunRow[]): Promise<AutomationDefinitionRun[]> {
  const deliveries = new Map<string, AutomationDefinitionDelivery[]>();
  for (const orgId of new Set(rows.map(row => row.org_id))) {
    const runIds = rows.filter(row => row.org_id === orgId).map(row => row.run_id);
    const found = await query<DefinitionDeliveryRow>(
      `SELECT * FROM automation_definition_deliveries
        WHERE org_id=$1 AND run_id=ANY($2::text[])
        ORDER BY run_id,created_at,destination_snapshot->>'destinationId',delivery_id`,
      [required(orgId, "org id"), runIds]
    );
    for (const delivery of found) {
      const key = `${delivery.org_id}\0${delivery.run_id}`;
      deliveries.set(key, [...(deliveries.get(key) ?? []), definitionDeliveryFromRow(delivery)]);
    }
  }
  return rows.map(row => definitionRunFromRow(row, deliveries.get(`${row.org_id}\0${row.run_id}`) ?? []));
}

export async function listAutomationDefinitionRunPage(
  orgId: string,
  automationId: string,
  options: { limit: number; before?: { createdAt: string; runId: string } }
): Promise<AutomationDefinitionRunPage> {
  const limit = options.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("direct agent run limit must be between 1 and 100");
  const before = options.before;
  if (before !== undefined && (!Number.isFinite(new Date(before.createdAt).getTime()) || !before.runId.trim())) throw new Error("direct agent run cursor is invalid");
  const rows = await query<DefinitionRunRow & { created_at_cursor: string }>(
    `SELECT *,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor FROM automation_definition_runs
      WHERE org_id=$1 AND agent_id=$2
        AND ($3::timestamptz IS NULL OR (created_at,run_id)<($3::timestamptz,$4))
      ORDER BY created_at DESC,run_id DESC LIMIT $5`,
    [required(orgId, "org id"), required(automationId, "automation id"), before?.createdAt ?? null, before?.runId ?? null, limit + 1]
  );
  const hasMore = rows.length > limit;
  const runs = await definitionRunsWithDeliveries(rows.slice(0, limit));
  const last = rows[limit - 1];
  return { runs, nextCursor: hasMore && last ? { createdAt: last.created_at_cursor, runId: last.run_id } : null };
}

/** A bounded public state, without run output, errors or permission details. */
export async function listAutomationDefinitionAvatarStates(orgId: string, automationIds: readonly string[]): Promise<Map<string, "running" | "succeeded" | "failed" | "permission">> {
  if (automationIds.length === 0) return new Map();
  const rows = await query<{ agent_id: string; status: string; waiting: boolean }>(
    `SELECT DISTINCT ON (agent_id) agent_id,status,
       (status='running' AND (access_wait_execution_id IS NOT NULL OR error_code IN ('input_requested','authorization_required'))) IS TRUE AS waiting
     FROM automation_definition_runs
     WHERE org_id=$1 AND agent_id=ANY($2::text[])
     ORDER BY agent_id,
       CASE WHEN status='running' AND (access_wait_execution_id IS NOT NULL OR error_code IN ('input_requested','authorization_required')) THEN 0
         WHEN status='running' THEN 1 WHEN status='queued' THEN 2 ELSE 3 END,
       created_at DESC,run_id DESC`,
    [required(orgId, "org id"), automationIds]
  );
  const states = new Map<string, "running" | "succeeded" | "failed" | "permission">(
    rows.map(row => [row.agent_id, row.waiting ? "permission" : row.status === "completed" ? "succeeded" : row.status === "failed" ? "failed" : "running"])
  );
  const chats = await query<{ agent_id: string; running: boolean; waiting: boolean; latest_status: string | null }>(
    `WITH runs AS (
       SELECT agent_id,session_id,created_at,run_id,
         first_value(COALESCE(finished_at,created_at)) OVER (
           PARTITION BY agent_id ORDER BY created_at DESC,run_id DESC) AS result_at
         FROM automation_definition_runs WHERE org_id=$1 AND agent_id=ANY($2::text[])
     ), conversation AS (
       SELECT DISTINCT ON (agent_id) agent_id,session_id,result_at FROM runs
        WHERE session_id IS NOT NULL
        ORDER BY agent_id,created_at DESC,run_id DESC
     )
     SELECT conversation.agent_id,
       bool_or(chat.run_status='running') AS running,
       bool_or(chat.run_status='waiting') AS waiting,
       (array_agg(CASE WHEN chat.updated_at >= conversation.result_at THEN chat.run_status END
         ORDER BY chat.created_at DESC,chat.session_id DESC))[1] AS latest_status
       FROM conversation JOIN console_chats chat ON chat.org_id=$1
         AND (chat.session_id=conversation.session_id OR chat.prior_session_ids ? conversation.session_id)
      WHERE chat.run_status IS NOT NULL
      GROUP BY conversation.agent_id`,
    [required(orgId, "org id"), automationIds]
  );
  for (const chat of chats) {
    const state = states.get(chat.agent_id);
    if (state === "permission") continue;
    if (chat.running) states.set(chat.agent_id, "running");
    else if (chat.waiting && state !== "running") states.set(chat.agent_id, "permission");
    else if (chat.latest_status === "failed" && state !== "running") states.set(chat.agent_id, "failed");
  }
  return states;
}

export interface AutomationDefinitionConversation {
  sessionId: string;
  /** When the agent's newest reply was written, or null before its first reply. */
  lastMessageAt: string | null;
  /** The start of that reply, as the run recorded it. */
  lastMessagePreview: string | null;
}

/** How much of a reply a list row's preview is cut from. */
const CONVERSATION_PREVIEW_CHARS = 600;

/**
 * Whether a member may read a session an agent's run was delivered into.
 * Whoever may see the agent, its owner or someone it is shared with, may read
 * its conversation.
 */
export async function automationRunSessionVisibleTo(
  orgId: string,
  sessionId: string,
  caller: { principalId: string; clerkOrganizationId: string }
): Promise<boolean> {
  // A deleted agent's runs carry the sharing it had when it was deleted, and
  // are owner-only when it was deleted before that was recorded.
  const rows = await query<{ owner_principal_id: string | null; owner_clerk_organization_id: string | null; sharing: unknown }>(
    `SELECT COALESCE(definition.owner_principal_id, run.definition_snapshot->>'owner_principal_id') AS owner_principal_id,
            COALESCE(definition.owner_clerk_organization_id, run.definition_snapshot->>'owner_clerk_organization_id') AS owner_clerk_organization_id,
            CASE WHEN definition.agent_id IS NULL THEN run.definition_snapshot->'deleted_agent_sharing' ELSE definition.sharing END AS sharing
       FROM automation_definition_runs run
       LEFT JOIN automation_definitions definition ON definition.org_id=run.org_id AND definition.agent_id=run.agent_id
      WHERE run.org_id=$1 AND run.session_id=$2`,
    [required(orgId, "org id"), required(sessionId, "session id")]
  );
  return rows.some(row => {
    if (row.owner_principal_id === null || row.owner_clerk_organization_id !== caller.clerkOrganizationId) return false;
    const member = caller.principalId.replace(/^clerk:/u, "");
    if (row.owner_principal_id.replace(/^clerk:/u, "") === member) return true;
    const sharing = sharingConfig(row.sharing);
    return sharing.orgWide || sharing.editors.some(editor => editor.replace(/^clerk:/u, "") === member);
  });
}

/**
 * Each agent's conversation, by agent: the session its newest run was
 * delivered into, and the newest reply any of its runs finished with. Every
 * run of an agent shares one conversation, so the newest run that reached a
 * session names it.
 */
export async function listAutomationDefinitionConversations(orgId: string): Promise<Map<string, AutomationDefinitionConversation>> {
  const rows = await query<{ agent_id: string; session_id: string; preview: string | null; replied_at: Date | null }>(
    `WITH conversation AS (
       SELECT DISTINCT ON (agent_id) agent_id,session_id FROM automation_definition_runs
        WHERE org_id=$1 AND session_id IS NOT NULL
        ORDER BY agent_id,created_at DESC,run_id DESC
     ), reply AS (
       SELECT DISTINCT ON (agent_id) agent_id,left(final_output,$2::int) AS preview,finished_at AS replied_at FROM automation_definition_runs
        WHERE org_id=$1 AND session_id IS NOT NULL AND finished_at IS NOT NULL AND btrim(COALESCE(final_output,''))<>''
        ORDER BY agent_id,finished_at DESC,run_id DESC
     )
     SELECT conversation.agent_id,conversation.session_id,reply.preview,reply.replied_at
       FROM conversation LEFT JOIN reply USING (agent_id)`,
    [required(orgId, "org id"), CONVERSATION_PREVIEW_CHARS]
  );
  return new Map(rows.map(row => [row.agent_id, {
    sessionId: row.session_id,
    lastMessageAt: row.replied_at === null ? null : row.replied_at.toISOString(),
    lastMessagePreview: row.preview
  }]));
}

export async function createAutomationDefinitionRun(input: { orgId: string; automationId: string; runId?: string; occurrence: NormalizedAutomationOccurrence }, adapters: AutomationAdapterRegistry, selectDestinations?: (definition: AutomationDefinition) => AutomationDestinationConfig[]): Promise<AutomationDefinitionRun> {
  return transaction(async client => {
    await requireAutomationAdmission(client, required(input.orgId, "org id"));
    const occurrence = normalizedOccurrence(input.occurrence);
    if (occurrence.source === "agent-mention") {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [JSON.stringify(["agent-mention", input.orgId, occurrence.deliveryId])]);
      const accepted = (await client.query<DefinitionRunRow>(
        `SELECT * FROM automation_definition_runs
          WHERE org_id=$1 AND occurrence->>'source'='agent-mention' AND occurrence->>'deliveryId'=$2
          ORDER BY created_at,run_id LIMIT 1`, [input.orgId, occurrence.deliveryId]
      )).rows[0];
      if (accepted) return definitionRunFromRow(accepted);
    }
    const definition = (await client.query<DefinitionRow>(`SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`, [required(input.orgId, "org id"), required(input.automationId, "automation id")])).rows[0];
    if (!definition) throw new Error("agent definition not found");
    const snapshot: AutomationDefinitionRun["definition"] = definitionFromRow(definition, adapters);
    if (!snapshot.enabled) throw new Error("agent definition is not enabled with compatible adapters");
    const runId = input.runId ? required(input.runId, "run id") : randomUUID();
    const existing = await client.query<DefinitionRunRow>(
      `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2 AND occurrence->>'deliveryId'=$3`,
      [snapshot.orgId, snapshot.automationId, occurrence.deliveryId]
    );
    if (existing.rows[0]) return definitionRunFromRow(existing.rows[0]);
    if (selectDestinations) {
      const originalDestinations = structuredClone(snapshot.destinations);
      const selected = selectDestinations(snapshot).map(destination => adapters.validateDestination(destination));
      // A "chat" destination names the console chat that invoked the run, not a
      // configured delivery target, so it is exempt from the saved-destination
      // subset check. Every other type must still be one the definition saved.
      if (selected.length === 0 || new Set(selected.map(destination => destination.destinationId)).size !== selected.length
        || selected.some(destination => destination.type !== "chat"
          && !snapshot.destinations.some(saved => saved.destinationId === destination.destinationId && saved.type === destination.type && saved.version === destination.version))) {
        throw new Error("Run destinations must select configured destinations");
      }
      if (!isDeepStrictEqual(originalDestinations, selected)) snapshot.appRequirementsDestinations = originalDestinations;
      snapshot.destinations = selected;
    }
    if (!await hasDirectRunCapacity(client, snapshot.orgId)) throw new Error("direct agent tenant capacity is exhausted");
    const inserted = await client.query<DefinitionRunRow>(
      `INSERT INTO automation_definition_runs (org_id,run_id,agent_id,definition_snapshot,occurrence)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb) ON CONFLICT DO NOTHING RETURNING *`,
      [snapshot.orgId, runId, snapshot.automationId, JSON.stringify(definitionSnapshotForStorage(snapshot)), JSON.stringify(occurrence)]
    );
    if (inserted.rows[0]) return definitionRunFromRow(inserted.rows[0]);
    throw new Error("agent definition run id already exists");
  });
}

export async function getAutomationDefinitionRun(orgId: string, runId: string): Promise<AutomationDefinitionRun | null> {
  const rows = await query<DefinitionRunRow>(`SELECT r.*, (
    SELECT e.approval_call_id FROM executor_runs e WHERE e.org_id=r.org_id AND e.execution_id=r.access_wait_execution_id
      AND e.source_session_id=r.session_id AND e.state='awaiting_approval' LIMIT 1
    ) AS access_wait_call_id FROM automation_definition_runs r WHERE r.org_id=$1 AND r.run_id=$2`,
    [required(orgId, "org id"), required(runId, "run id")]);
  return rows[0] ? definitionRunWithDeliveries(rows[0]) : null;
}

/** Resolve a lost acceptance response without admitting or repeating work. */
export async function getAutomationBrowserTaskAttempt(input: {
  orgId: string; automationId: string; failureToken?: string; requestId: string;
}): Promise<AutomationDefinitionRun | null> {
  const rows = await query<DefinitionRunRow>(`SELECT * FROM automation_definition_runs
    WHERE org_id=$1 AND agent_id=$2 AND occurrence->>'source'='browser-recovery' AND occurrence->>'event'='verify'
      AND (occurrence->>'deliveryId'='browser-recovery:' || (occurrence->'payload'->>'failedRunId') || ':' || $3 OR (status IN ('queued','running','completed')
        AND occurrence->'payload'->>'failedRunId'=$4))
      AND ($4::text IS NULL OR occurrence->'payload'->>'failedRunId'=$4)
    ORDER BY (occurrence->>'deliveryId'='browser-recovery:' || (occurrence->'payload'->>'failedRunId') || ':' || $3) DESC,created_at DESC LIMIT 1`,
  [input.orgId, input.automationId, input.requestId, input.failureToken ?? null]);
  return rows[0] ? definitionRunWithDeliveries(rows[0]) : null;
}

/** Owner-requested continuation gets a new run and lease. The failed run
 * stays immutable and its private account binding remains authoritative. */
export async function continueAutomationBrowserTask(input: {
  orgId: string; automationId: string; failureToken: string; owner: AutomationDefinitionOwner; website: string; accountBinding: string; expectedAccount: string; requestId?: string; sourceSessionId?: string; origin?: string;
}, adapters: AutomationAdapterRegistry): Promise<AutomationDefinitionRun | null> {
  const website = new URL(input.website);
  if (website.protocol !== "https:" || website.origin !== input.website || website.username || website.password
    || !/^[a-f0-9]{64}$/u.test(input.accountBinding) || !input.expectedAccount?.trim() || input.expectedAccount.length > 200) return null;
  return transaction(async client => {
    await requireAutomationAdmission(client, input.orgId);
    const row = (await client.query<DefinitionRow>(`SELECT * FROM automation_definitions
      WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`, [input.orgId, input.automationId])).rows[0];
    if (!row) return null;
    const snapshot = definitionFromRow(row, adapters);
    const principal = (value: string) => value.replace(/^clerk:/u, "");
    if (!snapshot.enabled || principal(snapshot.owner.principalId) !== principal(input.owner.principalId)
      || snapshot.owner.clerkOrganizationId !== input.owner.clerkOrganizationId) return null;
    const deliveryId = `browser-recovery:${input.failureToken}:${input.requestId ?? input.failureToken}`;
    const existing = (await client.query<DefinitionRunRow>(`SELECT * FROM automation_definition_runs
      WHERE org_id=$1 AND agent_id=$2 AND (occurrence->>'deliveryId'=$3 OR
        (status IN ('queued','running') AND occurrence->>'source'='browser-recovery' AND occurrence->>'event'='verify'
          AND occurrence->'payload'->>'failedRunId'=$4)) ORDER BY created_at DESC LIMIT 1`,
    [input.orgId, input.automationId, deliveryId, input.failureToken])).rows[0];
    if (existing) return definitionRunWithDeliveries(existing);
    const health = (await client.query<{ browser_session_blocker: { failureToken?: string; origin?: string } }>(
      `SELECT ${AUTOMATION_BROWSER_SESSION_BLOCKER_SQL} AS browser_session_blocker FROM automation_definition_health h
       WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`, [input.orgId, input.automationId])).rows[0];
    if (health?.browser_session_blocker?.failureToken !== input.failureToken) return null;
    const failed = (await client.query<DefinitionRunRow>(`SELECT * FROM automation_definition_runs
      WHERE org_id=$1 AND agent_id=$2 AND run_id=$3 AND status='failed'`, [input.orgId, input.automationId, input.failureToken])).rows[0];
    if (!failed || !["browser_sign_in_required", "automation_action_verification_required"].includes(failed.error_code ?? "")) return null;
    const { appRequirementsDestinations, ...original } = definitionRunFromRow(failed).definition;
    // Health updates also touch updated_at, and invocation-specific routing and
    // the agent's colour are not edits. Compare the authored task, including its original delivery targets.
    if (!isDeepStrictEqual({ ...original, destinations: appRequirementsDestinations ?? original.destinations,
      updatedAt: snapshot.updatedAt, avatarTone: snapshot.avatarTone, avatarShape: snapshot.avatarShape }, snapshot)) return null;
    if (!await hasDirectRunCapacity(client, input.orgId)) return null;
    // Fresh evidence must come from this attempt, never a read before failure.
    const previous = (failed.result_repair_state ?? { version: 1, writeAttempted: false }) as AutomationDefinitionResultRepairState;
    if (previous.version !== 1 || typeof previous.writeAttempted !== "boolean") return null;
    if (failed.error_code === "automation_action_verification_required" && previous.browserWriteAttempted !== true) return null;
    const origin = health.browser_session_blocker.origin ?? input.origin
      ?? (failed.error_code === "browser_sign_in_required" ? website.origin : undefined);
    if (!origin) return null;
    const accountOrigin = new URL(origin);
    if (accountOrigin.protocol !== "https:" || accountOrigin.origin !== origin || accountOrigin.username || accountOrigin.password) return null;
    const recovery: AutomationDefinitionResultRepairState = {
      version: 1, writeAttempted: previous.writeAttempted, browserSignInOrigin: origin,
      ...(failed.session_id ? { priorSessionId: failed.session_id } : {})
    };
    const recoveryRunId = randomUUID();
    const occurrence = { deliveryId, source: "browser-recovery", event: "verify", occurredAt: new Date().toISOString(),
      payload: { failedRunId: input.failureToken, origin, website: website.origin,
        sourceSessionId: input.sourceSessionId ?? failed.session_id, accountBinding: input.accountBinding,
        expectedAccount: input.expectedAccount, continuationRunId: recoveryRunId } };
    await client.query(`UPDATE automation_definition_health SET browser_session_blocker=$3::jsonb
      WHERE org_id=$1 AND agent_id=$2`, [input.orgId, input.automationId,
      JSON.stringify({ ...health.browser_session_blocker, origin })]);
    const created = (await client.query<DefinitionRunRow>(`INSERT INTO automation_definition_runs
      (org_id,run_id,agent_id,definition_snapshot,occurrence,result_repair_state)
      VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb) RETURNING *`, [input.orgId, recoveryRunId, input.automationId,
      JSON.stringify(definitionSnapshotForStorage(snapshot)), JSON.stringify(occurrence), JSON.stringify(recovery)])).rows[0]!;
    return definitionRunWithDeliveries(created);
  });
}

export async function listQueuedAutomationDefinitionRuns(orgId: string, limit = 25): Promise<AutomationDefinitionRun[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("direct agent run limit must be between 1 and 100");
  const rows = await query<DefinitionRunRow>(
    `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND status='queued' ORDER BY created_at,run_id LIMIT $2`,
    [required(orgId, "org id"), limit]
  );
  return definitionRunsWithDeliveries(rows);
}

const automationRunClaimLockKey = (orgId: string) => `automation-run-claim:${orgId}`;

/** Serializes every queued-to-running transition of one tenant so the sibling
 * check inside each claim sees committed rows, never a concurrent claimer's
 * uncommitted ones. Always taken first, before any row lock. */
const lockAutomationRunClaims = (client: PoolClient, orgId: string) =>
  client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [automationRunClaimLockKey(orgId)]);

const AUTOMATION_RUN_NO_RUNNING_SIBLING = `
          AND NOT EXISTS (
            SELECT 1 FROM automation_definition_runs busy
             WHERE busy.org_id=automation_definition_runs.org_id
               AND busy.agent_id=automation_definition_runs.agent_id
               AND (busy.status='running' OR (busy.status='queued' AND busy.input_wait_cancellation IS NOT NULL)))`;

/** A running run whose wait has outlived its deadline. */
const EXPIRED_AUTOMATION_RUN_WAIT = `status='running' AND input_wait_expires_at<=$2
  AND (access_wait_execution_id IS NOT NULL OR COALESCE(error_code,'') IN ('input_requested','authorization_required'))
  AND NOT (occurrence->>'source'='agent-mention' AND EXISTS (
    SELECT 1 FROM executor_runs permission
    WHERE permission.org_id=automation_definition_runs.org_id
      AND permission.execution_id=automation_definition_runs.access_wait_execution_id
      AND permission.source_session_id=automation_definition_runs.session_id
      AND jsonb_typeof(permission.fixed_operation->'identity')='string'
      AND permission.approval_principal#>>'{attributes,runId}'=automation_definition_runs.run_id::text
      AND permission.approval_principal#>>'{attributes,automationId}'=automation_definition_runs.agent_id::text
      AND permission.approval_request_id IS NOT NULL
      AND permission.approval_cancelled_at IS NULL
      AND permission.state IN ('awaiting_approval','declined')
      AND (permission.approval_decision IS NULL OR permission.renewal_call_id IS NOT NULL)))`;

const AUTOMATION_RUN_NOT_WAITING_FOR_INPUT = `
          AND COALESCE(error_code, '') NOT IN ('input_requested', 'authorization_required')`;

const AUTOMATION_RUN_HEALTHY = `
          AND EXISTS (SELECT 1 FROM automation_definitions d
            WHERE d.org_id=automation_definition_runs.org_id AND d.agent_id=automation_definition_runs.agent_id AND d.enabled=true)`;
const AUTOMATION_RUN_HEALTHY_OR_MENTIONED = AUTOMATION_RUN_HEALTHY;

async function expireWaitingWebhookRuns(client: PoolClient, orgId: string, now: Date): Promise<void> {
  await client.query(
    `UPDATE automation_definition_runs SET status='failed',finished_at=$2,error_code='automation_event_expired',
      error_message='This webhook waited more than seven days. Review its current provider state before retrying.'
     WHERE org_id=$1 AND status='queued' AND occurrence->>'source'='webhook' AND created_at<$3`,
    [orgId, now, new Date(now.getTime() - 7 * 24 * 60 * 60_000)]
  );
}

/**
 * Atomically claims one already admitted run in the verified tenant, unless the
 * automation already has a running run. One automation's turns serialize on its
 * single agent session, so a queued sibling waits for the next claim instead of
 * running concurrently.
 */
export async function claimQueuedAutomationDefinitionRun(orgId: string, runId: string, now = new Date()): Promise<AutomationDefinitionRun | null> {
  validScheduleDate(now, "direct run claim time");
  const tenantId = required(orgId, "org id");
  const id = required(runId, "run id");
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, tenantId)) return null;
    await lockAutomationRunClaims(client, tenantId);
    await lockDefinitionForRun(client, tenantId, id);
    await retireAutomationVerificationPauses(client, tenantId, { runId: id });
    await expireWaitingWebhookRuns(client, tenantId, now);
    const rows = await client.query<DefinitionRunRow>(
      `UPDATE automation_definition_runs
          SET status='running',started_at=$3,claim_recorded_at=clock_timestamp(),lease_token=$4,lease_until=$5
        WHERE org_id=$1 AND run_id=$2 AND status='queued'
${AUTOMATION_RUN_NO_RUNNING_SIBLING}
${AUTOMATION_RUN_HEALTHY_OR_MENTIONED}
        RETURNING *`,
      [tenantId, id, now, randomUUID(), new Date(now.getTime() + 10 * 60_000)]
    );
    return rows.rows[0] ? definitionRunWithDeliveries(rows.rows[0]) : null;
  });
}

/** Claims independent queued runs; runs of an automation that is already running stay queued for a later tick. */
export async function claimQueuedAutomationDefinitionRuns(orgId: string, limit = 25, now = new Date(), automationId?: string): Promise<AutomationDefinitionRun[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("direct agent run claim limit must be between 1 and 100");
  validScheduleDate(now, "direct run claim time");
  const agentId = automationId === undefined ? null : required(automationId, "automation id");
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, required(orgId, "org id"))) return [];
    const tenantId = required(orgId, "org id");
    // One lock per tenant, taken before any row lock, freezes the queue for
    // the whole claim: candidates cannot move under a concurrent claimer, so
    // a full batch can be claimed and no overlapping worker is skipped.
    await lockAutomationRunClaims(client, tenantId);
    await expireWaitingWebhookRuns(client, tenantId, now);
    const candidates = await client.query<DefinitionRunRow>(
      `SELECT * FROM (
         SELECT DISTINCT ON (agent_id) * FROM automation_definition_runs
          WHERE org_id=$1 AND status='queued' AND ($3::text IS NULL OR agent_id=$3)
${AUTOMATION_RUN_NO_RUNNING_SIBLING}
${AUTOMATION_RUN_HEALTHY_OR_MENTIONED}
          ORDER BY agent_id,created_at,run_id
       ) eligible
        ORDER BY created_at,run_id LIMIT $2`,
      [tenantId, limit, agentId]
    );
    const claimed: DefinitionRunRow[] = [];
    for (const candidate of candidates.rows) {
      await lockDefinitionForRun(client, tenantId, candidate.run_id);
      await retireAutomationVerificationPauses(client, tenantId, { runId: candidate.run_id });
      const rows = await client.query<DefinitionRunRow>(
        `UPDATE automation_definition_runs
            SET status='running',started_at=$3,claim_recorded_at=clock_timestamp(),lease_token=$4,lease_until=$5
          WHERE org_id=$1 AND run_id=$2 AND status='queued'
${AUTOMATION_RUN_NO_RUNNING_SIBLING}
${AUTOMATION_RUN_HEALTHY_OR_MENTIONED}
          RETURNING *`,
        [tenantId, candidate.run_id, now, randomUUID(), new Date(now.getTime() + 10 * 60_000)]
      );
      if (rows.rows[0]) claimed.push(rows.rows[0]);
    }
    return definitionRunsWithDeliveries(claimed);
  });
}

/** Closed report approvals remain closed when later recipients get their own phase. */
async function insertAutomationRunDelivery(client: PoolClient, row: DefinitionRunRow, destination: AutomationDestinationConfig): Promise<DefinitionDeliveryRow> {
  const key = automationDefinitionDeliveryKey(row.run_id, destination.destinationId);
  const state = row.result_repair_state as AutomationDefinitionResultRepairState | null;
  const closed = state?.reportSendDestinations?.[key] ?? (state?.reportSend?.reportDeliveryKey === key ? state.reportSend : undefined);
  const blocked = destination.type === "email" && (closed?.waitExpired === true || closed?.waitDeclined === true);
  const inserted = await client.query<DefinitionDeliveryRow>(`INSERT INTO automation_definition_deliveries
    (org_id,delivery_id,run_id,destination_snapshot,delivery_key,status,settled_at,error_code,error_message)
    VALUES ($1,$2,$3,$4::jsonb,$5,$6,CASE WHEN $7::boolean THEN clock_timestamp() END,
      CASE WHEN $7::boolean THEN 'destination_needs_owner' END,CASE WHEN $7::boolean THEN $8 END) RETURNING *`,
  [row.org_id, randomUUID(), row.run_id, JSON.stringify(destination), key, blocked ? "failed" : "pending", blocked,
    `Report approval ${closed?.waitExpired ? "expired" : "was declined"}. The finished task report is preserved; review this email destination before retrying.`]);
  return inserted.rows[0]!;
}

/** A report-only wait cannot discard the finished task or another recipient's card. */
async function settleClosedReportWait(client: PoolClient, row: DefinitionRunRow, now: Date,
  ending: "expiry" | "decline", deliveryEnvironment?: string): Promise<boolean> {
  const saved = row.result_repair_state as (AutomationDefinitionResultRepairState & {
    turnStartedAt?: string; deliveryArtifacts?: ChatArtifact[]; deliveryArtifactSource?: { runId: string; sessionId: string }
  }) | null;
  const send = saved?.reportSend;
  const task = send?.taskOutcome;
  const definition = definitionRunFromRow(row).definition;
  const reportDestination = definition.destinations.find(destination => destination.type === "email" && destination.destinationId === send?.destinationId);
  if (send && reportDestination && send.reportDeliveryKey === automationDefinitionDeliveryKey(row.run_id, send.destinationId)
    && typeof send.report === "string" && send.report.trim() && task && ["completed", "failed"].includes(task.status)
    && (task.status === "completed" ? task.errorCode === null : typeof task.errorCode === "string" && task.errorCode.trim())) {
    const report = boundedAutomationReport(send.report);
    const closed = ending === "expiry" ? { waitExpired: true as const } : { waitDeclined: true as const };
    const recovery = { ...saved, reportSend: { ...send, report, ...closed }, reportSendDestinations: {
      ...saved?.reportSendDestinations, [send.reportDeliveryKey]: { destinationId: send.destinationId, connection: send.connection,
        tool: send.tool, target: send.target, subject: send.subject, ...closed }
    } };
    // Older report phases did not freeze files before asking. Freeze their
    // original run window now, in this transaction, before delivery can start.
    const sourceSessionId = saved?.deliveryArtifactSource?.sessionId ?? saved?.priorSessionId ?? row.session_id;
    const startedAt = saved?.turnStartedAt === undefined ? null : new Date(saved.turnStartedAt);
    if (deliveryEnvironment && recovery.deliveryArtifacts === undefined && sourceSessionId && startedAt && Number.isFinite(startedAt.getTime())) {
      recovery.deliveryArtifacts = (await listChatArtifacts({ orgId: row.org_id, environment: deliveryEnvironment,
        sourceSessionId, createdAfter: startedAt }, client)).slice(0, AUTOMATION_RUN_ARTIFACT_LIMIT);
      recovery.deliveryArtifactSource = { runId: row.run_id, sessionId: sourceSessionId };
    }
    const remainingEmail = definition.destinations.some(destination => destination.type === "email"
      && !Object.hasOwn(recovery.reportSendDestinations, automationDefinitionDeliveryKey(row.run_id, destination.destinationId)));
    if (remainingEmail) {
      // Keep the old session until its parked turn is cancelled. Claims for this
      // agent wait for that acknowledgement, then the runtime advances the
      // report without a model turn or redoing the task.
      if (row.session_id) recovery.priorSessionId = row.session_id;
      await client.query(`UPDATE automation_definition_runs SET status='queued',started_at=NULL,finished_at=NULL,
        error_code=NULL,error_message=NULL,result_repair_reason='delivery_incomplete',result_repair_state=$3::jsonb,
        lease_token=NULL,lease_until=NULL,${CLEAR_INPUT_WAIT_STATE}
        WHERE org_id=$1 AND run_id=$2`, [row.org_id, row.run_id, JSON.stringify(recovery)]);
      return true;
    }
    const errorMessage = task.status === "failed" ? report.slice(0, 2000) : null;
    await client.query(`UPDATE automation_definition_runs SET status=$3,final_output=$4,error_code=$5,error_message=$6,result_repair_state=$7::jsonb,lease_token=NULL,lease_until=NULL,finished_at=$8
      WHERE org_id=$1 AND run_id=$2`, [row.org_id, row.run_id, task.status, report, task.errorCode, errorMessage, JSON.stringify(recovery), now]);
    for (const destination of definition.destinations) await insertAutomationRunDelivery(client, { ...row, result_repair_state: recovery }, destination);
    await recordAutomationDefinitionRunOutcome(client, { orgId: row.org_id, automationId: row.agent_id, runId: row.run_id,
      status: task.status, errorCode: task.errorCode, errorMessage });
    return true;
  }
  return false;
}

/** Reconciles direct runs whose scheduler process or Eve session stopped reporting lifecycle events. */
export async function recoverAutomationDefinitionRunState(orgId: string, now = new Date(), deliveryEnvironment?: string): Promise<number> {
  validScheduleDate(now, "direct run recovery time");
  return transaction(async client => {
    const tenantId = required(orgId, "org id");
    const staleBefore = new Date(now.getTime() - 30 * 60_000);
    const candidates = await client.query<{ agent_id: string }>(
      `SELECT DISTINCT agent_id FROM automation_definition_runs
        WHERE org_id=$1 AND status='running' AND session_id IS NOT NULL AND started_at<$2
          AND access_wait_execution_id IS NULL
          AND (lease_until IS NULL OR lease_until<=$3) AND result_repair_attempts>=$4
${AUTOMATION_RUN_NOT_WAITING_FOR_INPUT}`,
      [tenantId, staleBefore, now, AUTOMATION_SESSION_RECOVERY_LIMIT]
    );
    await lockDefinitions(client, tenantId, candidates.rows.map(row => row.agent_id));
    const startupRows = await client.query(
      `UPDATE automation_definition_runs SET status='queued',started_at=NULL,lease_token=NULL,lease_until=NULL
        WHERE org_id=$1 AND status='running' AND session_id IS NULL AND started_at<$2
          AND access_wait_execution_id IS NULL
          AND (lease_until IS NULL OR lease_until<=$3)
${AUTOMATION_RUN_NOT_WAITING_FOR_INPUT}
        RETURNING run_id`,
      [tenantId, new Date(now.getTime() - 5 * 60_000), now]
    );
    // A run whose session keeps dying gets the same bounded number of attempts
    // as one the runtime failed deliberately, then settles as a real failure so
    // the automation's health reflects it instead of requeueing forever.
    const exhausted = await client.query<{ agent_id: string; run_id: string }>(
      `UPDATE automation_definition_runs
          SET status='failed',finished_at=$4,lease_token=NULL,lease_until=NULL,
              error_code='automation_session_failed',
              error_message='Automation session stopped reporting a terminal outcome after infrastructure recovery.'
        WHERE org_id=$1 AND status='running' AND session_id IS NOT NULL AND started_at<$2
          AND access_wait_execution_id IS NULL
          AND (lease_until IS NULL OR lease_until<=$3)
          AND result_repair_attempts>=$5
${AUTOMATION_RUN_NOT_WAITING_FOR_INPUT}
        RETURNING agent_id,run_id`,
      [tenantId, staleBefore, now, now, AUTOMATION_SESSION_RECOVERY_LIMIT]
    );
    for (const { agent_id: automationId, run_id: runId } of exhausted.rows) {
      await recordAutomationDefinitionRunOutcome(client, {
        orgId: tenantId,
        automationId,
        runId,
        status: "failed",
        errorCode: "automation_session_failed"
      });
    }
    const repairRows = await client.query(
      `UPDATE automation_definition_runs
          SET status='queued',session_id=NULL,started_at=NULL,finished_at=NULL,lease_token=NULL,lease_until=NULL,
              error_code=CASE WHEN error_code='automation_operation_unresolved' THEN error_code ELSE NULL END,
              error_message=NULL,result_repair_attempts=result_repair_attempts+1,
              result_repair_reason='session_failed',result_repair_message='Automation session stopped reporting a terminal outcome.',
              result_repair_state=jsonb_set(
                COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb),
                '{priorSessionId}',to_jsonb(session_id),true
              )
        WHERE org_id=$1 AND status='running' AND session_id IS NOT NULL AND started_at<$2
          AND access_wait_execution_id IS NULL
          AND (lease_until IS NULL OR lease_until<=$3)
          AND result_repair_attempts<$4
${AUTOMATION_RUN_NOT_WAITING_FOR_INPUT}
        RETURNING run_id`,
      [tenantId, staleBefore, now, AUTOMATION_SESSION_RECOVERY_LIMIT]
    );
    /* Every wait has a deadline in input_wait_expires_at: a person's input card and
       an authorization request get the long limit, a connector approval card its own
       short one. An unattended run has nobody to answer later, so an expired wait
       fails the run and the owner sees why. */
    const expiring = await client.query<{ agent_id: string; access_wait_execution_id: string | null }>(
      `SELECT agent_id,access_wait_execution_id FROM automation_definition_runs
        WHERE org_id=$1 AND ${EXPIRED_AUTOMATION_RUN_WAIT}`,
      [tenantId, now]
    );
    await lockDefinitions(client, tenantId, [...new Set(expiring.rows.map(row => row.agent_id))]);
    const expired = await client.query<DefinitionRunRow>(
      `UPDATE automation_definition_runs
          SET status='failed',finished_at=$2,lease_token=NULL,lease_until=NULL,
              error_code=CASE WHEN access_wait_execution_id LIKE $3 THEN
                CASE WHEN input_wait_response IS NOT NULL THEN 'input_wait_handoff_expired' ELSE 'input_wait_expired' END
                ELSE 'access_wait_expired' END,
              error_message=CASE WHEN access_wait_execution_id LIKE $3
                THEN CASE WHEN input_wait_response IS NOT NULL
                  THEN 'The run stopped because its recorded answer could not be handed off before the recovery deadline.'
                  ELSE 'The run stopped for a '||COALESCE(input_wait_kind,'input')||' request that nobody answered before the deadline.' END
                  ||COALESCE(' '||input_wait_prompt,'')
                -- A connector card names the action it asked about, so the owner knows what to allow.
                ELSE COALESCE((SELECT 'The run stopped because nobody approved '
                    ||lower(replace(regexp_replace(card.fixed_operation->>'tool','^(queries|mutations)[.]',''),'_',' '))
                    ||' on '||split_part(card.fixed_operation->>'connection','.',1)
                    ||' before the deadline. Approve it when the next run asks, or choose Always run this tool for it in Plugins.'
                  FROM executor_runs card
                  WHERE card.org_id=automation_definition_runs.org_id AND card.execution_id=automation_definition_runs.access_wait_execution_id
                    AND card.fixed_operation->>'tool' IS NOT NULL AND card.fixed_operation->>'connection' IS NOT NULL
                  ORDER BY card.started_at DESC LIMIT 1),
                  'The run stopped for a permission or sign-in request that nobody answered before the deadline.') END,
              input_wait_cancellation=CASE WHEN access_wait_execution_id LIKE $3 THEN COALESCE(input_wait_cancellation,
                jsonb_build_object('requestIds',string_to_array(substring(access_wait_execution_id FROM 7),',')))
                -- An expired connector card leaves its turn parked on the approval; the
                -- next run's message would join that turn. Name it so it is cancelled.
                ELSE (SELECT jsonb_build_object('turnId',parked.source_turn_id) FROM executor_runs parked
                  WHERE parked.org_id=automation_definition_runs.org_id AND parked.execution_id=automation_definition_runs.access_wait_execution_id
                    AND parked.source_session_id=automation_definition_runs.session_id AND parked.source_turn_id IS NOT NULL
                  ORDER BY parked.started_at DESC LIMIT 1) END,
              ${CLEAR_INPUT_WAIT_STATE}
        WHERE org_id=$1 AND ${EXPIRED_AUTOMATION_RUN_WAIT}
        RETURNING *`,
      [tenantId, now, `${AUTOMATION_INPUT_WAIT_PREFIX}%`]
    );
    for (const row of expired.rows) {
      if (!await settleClosedReportWait(client, row, now, "expiry", deliveryEnvironment)) {
        await recordAutomationDefinitionRunOutcome(client, { orgId: tenantId, automationId: row.agent_id, runId: row.run_id,
          status: "failed", errorCode: row.error_code, errorMessage: row.error_message });
      }
    }
    // The card of an expired connector wait is dead, so a late click cannot resume anything.
    const deadCards = expiring.rows.flatMap(row => row.access_wait_execution_id === null
      || row.access_wait_execution_id.startsWith(AUTOMATION_INPUT_WAIT_PREFIX) ? [] : [row.access_wait_execution_id]);
    if (deadCards.length > 0) await client.query(
      `UPDATE executor_runs SET approval_cancelled_at=clock_timestamp(),approval_resume_settled_at=clock_timestamp()
        WHERE org_id=$1 AND execution_id=ANY($2::text[]) AND state='awaiting_approval' AND approval_principal IS NOT NULL`,
      [tenantId, deadCards]
    );
    return startupRows.rows.length + repairRows.rows.length + exhausted.rows.length + expired.rows.length;
  });
}

function scheduleConfig(definition: AutomationDefinition): { cron: string; timezone: string } | { everyDays: number; time: string; timezone: string } | null {
  if (definition.trigger.type !== "schedule") return null;
  const config = definition.trigger.config;
  if (!config || typeof config !== "object") return null;
  const { cron, everyDays, time, timezone } = config as { cron?: unknown; everyDays?: unknown; time?: unknown; timezone?: unknown };
  if (typeof timezone !== "string" || !timezone.trim()) return null;
  if (definition.trigger.version === 1) {
    return typeof cron === "string" && cron.trim() ? { cron, timezone } : null;
  }
  if (definition.trigger.version === 2) {
    return typeof everyDays === "number" && Number.isSafeInteger(everyDays) && everyDays >= 1 && everyDays <= 365 && typeof time === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(time)
      ? { everyDays, time, timezone }
      : null;
  }
  return null;
}

function validScheduleDate(value: Date, label: string): Date {
  if (!Number.isFinite(value.getTime())) throw new Error(`${label} is invalid`);
  return value;
}

export async function listDueAutomationDefinitionSchedules(
  orgId: string,
  now: Date,
  adapters: AutomationAdapterRegistry
): Promise<DueAutomationDefinitionSchedule[]> {
  validScheduleDate(now, "schedule reference time");
  const rows = await query<DefinitionRow & { next_fire_at: Date | null }>(
    `SELECT d.*,s.next_fire_at
       FROM automation_definitions d
       LEFT JOIN automation_definition_schedule_state s ON s.org_id=d.org_id AND s.agent_id=d.agent_id
      WHERE d.org_id=$1 AND d.enabled=true AND (s.next_fire_at IS NULL OR s.next_fire_at<=$2)
      ORDER BY s.next_fire_at NULLS FIRST,d.created_at,d.agent_id`,
    [required(orgId, "org id"), now]
  );
  return rows.flatMap(row => {
    const definition = definitionFromRow(row, adapters);
    const schedule = definition.enabled ? scheduleConfig(definition) : null;
    return schedule === null ? [] : [{ automationId: definition.automationId, ...schedule, nextFireAt: row.next_fire_at }];
  });
}

export async function initializeAutomationDefinitionSchedule(
  input: { orgId: string; automationId: string; nextFireAt: Date; replace?: boolean },
  adapters: AutomationAdapterRegistry
): Promise<boolean> {
  const nextFireAt = validScheduleDate(input.nextFireAt, "next schedule occurrence");
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, required(input.orgId, "org id"))) return false;
    const row = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [required(input.orgId, "org id"), required(input.automationId, "automation id")]
    )).rows[0];
    if (!row) return false;
    const definition = definitionFromRow(row, adapters);
    if (!definition.enabled || scheduleConfig(definition) === null) return false;
    const initialized = await client.query<{ agent_id: string }>(
      `INSERT INTO automation_definition_schedule_state (org_id,agent_id,next_fire_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (org_id,agent_id) DO UPDATE SET next_fire_at=EXCLUDED.next_fire_at,updated_at=now()
         WHERE automation_definition_schedule_state.next_fire_at IS NULL OR $4
       RETURNING agent_id`,
      [definition.orgId, definition.automationId, nextFireAt, input.replace === true]
    );
    return initialized.rows.length === 1;
  });
}

export async function admitDueAutomationDefinitionSchedule(
  input: {
    orgId: string; automationId: string; dueAt: Date; nextFireAt: Date;
    blockedAdvance?: () => { nextFireAt: Date; occurrences: number };
    /** The due time after this one has passed too, so this one run stands in for the rest. */
    laterDuePassed?: boolean;
  },
  adapters: AutomationAdapterRegistry
): Promise<{ kind: "accepted" | "duplicate" | "capacity" | "ineligible" | "skipped" | "frozen"; run?: AutomationDefinitionRun }> {
  const dueAt = validScheduleDate(input.dueAt, "due schedule occurrence");
  const nextFireAt = validScheduleDate(input.nextFireAt, "next schedule occurrence");
  const deliveryId = `schedule:${dueAt.toISOString()}`;
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, required(input.orgId, "org id"))) return { kind: "frozen" };
    const row = (await client.query<DefinitionRow>(
      `SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [required(input.orgId, "org id"), required(input.automationId, "automation id")]
    )).rows[0];
    if (!row) return { kind: "ineligible" };
    const definition = definitionFromRow(row, adapters);
    if (!definition.enabled || scheduleConfig(definition) === null) return { kind: "ineligible" };
    await retireAutomationVerificationPauses(client, definition.orgId, { automationId: definition.automationId });
    const existing = await client.query<DefinitionRunRow>(
      `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2 AND occurrence->>'deliveryId'=$3`,
      [definition.orgId, definition.automationId, deliveryId]
    );
    if (existing.rows[0]) return { kind: "duplicate", run: definitionRunFromRow(existing.rows[0]) };
    const state = (await client.query<{ next_fire_at: Date | null }>(
      `SELECT next_fire_at FROM automation_definition_schedule_state WHERE org_id=$1 AND agent_id=$2 FOR UPDATE`,
      [definition.orgId, definition.automationId]
    )).rows[0];
    if (!state || state.next_fire_at?.getTime() !== dueAt.getTime()) return { kind: "ineligible" };
    const blocked = (await client.query(
      `SELECT agent_id FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2
         AND status='running' AND access_wait_execution_id IS NOT NULL
         AND result_repair_reason IS DISTINCT FROM 'delivery_incomplete'`,
      [definition.orgId, definition.automationId]
    )).rows.length > 0;
    // A scheduled run that has not started yet already reads the newest state
    // when it does, so a second occurrence behind it adds only a stale repeat.
    // Without this a schedule faster than its runs queues without bound.
    const pending = (await client.query<Pick<DefinitionRunRow, "run_id">>(
      `SELECT run_id FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2
         AND status='queued' AND occurrence->>'source'='schedule'
         AND result_repair_reason IS DISTINCT FROM 'delivery_incomplete' ORDER BY created_at,run_id LIMIT 1 FOR UPDATE`,
      [definition.orgId, definition.automationId]
    )).rows[0];
    if (blocked || pending) {
      const advance = input.blockedAdvance?.();
      const blockedNextFireAt = advance ? validScheduleDate(advance.nextFireAt, "next blocked schedule occurrence") : nextFireAt;
      const blockedOccurrences = advance?.occurrences ?? 1;
      if (!Number.isSafeInteger(blockedOccurrences) || blockedOccurrences < 1 || blockedOccurrences > 1_000
        || blockedNextFireAt <= dueAt || blockedNextFireAt > nextFireAt) throw new Error("invalid blocked schedule advance");
      if (pending) {
        const previousStartedAt = (await client.query<{ started_at: Date }>(
          `SELECT started_at FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2
             AND occurrence->>'source'='schedule' AND started_at IS NOT NULL
             AND run_id<>$3 ORDER BY started_at DESC LIMIT 1`,
          [definition.orgId, definition.automationId, pending.run_id]
        )).rows[0]?.started_at;
        // Keep the waiting occurrence's identity and original due time. It now
        // covers the skipped periods too, even behind an owner-waiting run.
        await client.query(`UPDATE automation_definition_runs SET occurrence=jsonb_set(occurrence,'{payload}',
          COALESCE(occurrence->'payload','{}'::jsonb)||'{"laterScheduledTimesPassed":true}'::jsonb||
          CASE WHEN occurrence#>'{payload,previousRunStartedAt}' IS NULL AND $4::text IS NOT NULL
            THEN jsonb_build_object('previousRunStartedAt',$4::text) ELSE '{}'::jsonb END)
          WHERE org_id=$1 AND run_id=$2 AND status='queued' AND agent_id=$3`,
        [definition.orgId, pending.run_id, definition.automationId, previousStartedAt?.toISOString() ?? null]);
      }
      await client.query(`UPDATE automation_definition_schedule_state SET next_fire_at=$3,updated_at=now() WHERE org_id=$1 AND agent_id=$2`, [definition.orgId, definition.automationId, blockedNextFireAt]);
      await client.query(`INSERT INTO automation_definition_health (org_id,agent_id,missed_schedule_count)
        VALUES ($1,$2,$3) ON CONFLICT (org_id,agent_id) DO UPDATE
        SET missed_schedule_count=automation_definition_health.missed_schedule_count+$3,updated_at=now()`, [definition.orgId, definition.automationId, blockedOccurrences]);
      return { kind: pending ? "skipped" : "ineligible" };
    }
    if (!await hasDirectRunCapacity(client, definition.orgId)) return { kind: "capacity" };
    await client.query(
      `UPDATE automation_definition_schedule_state SET next_fire_at=$3,updated_at=now() WHERE org_id=$1 AND agent_id=$2`,
      [definition.orgId, definition.automationId, nextFireAt]
    );
    // A run that stands in for several passed due times says so, with when the
    // agent's previous scheduled run started, so a task that reads "the last
    // 15 minutes" can cover the whole gap instead of silently skipping it.
    const previousStartedAt = input.laterDuePassed === true ? (await client.query<{ started_at: Date }>(
      `SELECT started_at FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2
         AND occurrence->>'source'='schedule' AND started_at IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
      [definition.orgId, definition.automationId]
    )).rows[0]?.started_at : undefined;
    const occurrence: NormalizedAutomationOccurrence = {
      deliveryId, source: "schedule", event: "scheduled", occurredAt: dueAt.toISOString(), payload: {
        scheduledFor: dueAt.toISOString(),
        ...(input.laterDuePassed === true ? {
          laterScheduledTimesPassed: true,
          ...(previousStartedAt ? { previousRunStartedAt: previousStartedAt.toISOString() } : {})
        } : {})
      }
    };
    const inserted = await client.query<DefinitionRunRow>(
      `INSERT INTO automation_definition_runs (org_id,run_id,agent_id,definition_snapshot,occurrence)
       VALUES ($1,$2,$3,$4::jsonb,$5::jsonb) RETURNING *`,
      [definition.orgId, randomUUID(), definition.automationId, JSON.stringify(definitionSnapshotForStorage(definition)), JSON.stringify(occurrence)]
    );
    return { kind: "accepted", run: definitionRunFromRow(inserted.rows[0]!) };
  });
}

export async function markAutomationDefinitionRunRunning(input: { orgId: string; runId: string; leaseToken?: string }): Promise<boolean> {
  const orgId = required(input.orgId, "org id");
  const runId = required(input.runId, "run id");
  if (input.leaseToken === undefined) {
    return transaction(async client => {
      if (!await automationAdmissionOpen(client, orgId)) return false;
      await lockAutomationRunClaims(client, orgId);
      await lockDefinitionForRun(client, orgId, runId);
      await expireWaitingWebhookRuns(client, orgId, new Date());
      const rows = await client.query(
        `UPDATE automation_definition_runs SET status='running',started_at=COALESCE(started_at,now()),claim_recorded_at=clock_timestamp(),lease_token=$3,lease_until=now()+interval '10 minutes',
            result_repair_state=CASE WHEN session_id IS NULL AND result_repair_attempts=0
              THEN COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)||'{"reportDeliveryVersion":1}'::jsonb ELSE result_repair_state END
          WHERE org_id=$1 AND run_id=$2 AND status='queued'
${AUTOMATION_RUN_NO_RUNNING_SIBLING}
${AUTOMATION_RUN_HEALTHY_OR_MENTIONED}
          RETURNING run_id`,
        [orgId, runId, randomUUID()]
      );
      return rows.rows.length === 1;
    });
  }
  const rows = await query(
    `UPDATE automation_definition_runs SET lease_until=now()+interval '10 minutes',
        result_repair_state=CASE WHEN session_id IS NULL AND result_repair_attempts=0
          THEN COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)||'{"reportDeliveryVersion":1}'::jsonb ELSE result_repair_state END
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
${AUTOMATION_RUN_HEALTHY_OR_MENTIONED}
      RETURNING run_id`,
    [orgId, runId, required(input.leaseToken, "lease token")]
  );
  return rows.length === 1;
}

/**
 * Extends a direct-run lease only while the current worker still owns it. The
 * token is the ownership proof on its own: every path that takes the run away
 * (repair requeue, stale recovery, a new claim, any settle) clears or rotates
 * `lease_token` or ends `status`, so an expired lease the same worker still
 * holds may be extended rather than killing its live turn for a late heartbeat.
 */
export async function renewAutomationDefinitionRunLease(input: { orgId: string; runId: string; leaseToken: string; resumeWaiting?: boolean }): Promise<boolean> {
  const rows = await query(
    `UPDATE automation_definition_runs SET lease_until=now()+interval '10 minutes',
        input_wait_expires_at=CASE WHEN error_code IN ('input_requested','authorization_required') THEN NULL ELSE input_wait_expires_at END,
        error_code=CASE WHEN error_code IN ('input_requested','authorization_required') THEN NULL ELSE error_code END
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
        AND ($4 OR COALESCE(error_code, '') NOT IN ('input_requested','authorization_required')) RETURNING run_id`,
    [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"), input.resumeWaiting === true]
  );
  return rows.length === 1;
}

/** Parks the owned run without turning a durable human-input wait into failure. */
/**
 * Puts a running run back in the queue once as a repair attempt: the next
 * dispatch starts it in the agent's session with the resume instruction and
 * this message. Used when a turn failed before it asked for any tool call
 * (nothing reached a provider, so another attempt cannot repeat an action),
 * and when a run ended without a send it was required to make. Only the lease
 * holder can do it: once for task recovery and once per report destination,
 * never for a run waiting on a card, and a turn failure never after a
 * recorded write attempt.
 */
export async function requeueAutomationDefinitionRun(input: {
  orgId: string; runId: string; leaseToken: string; message: string;
  reason: "turn_failed" | "delivery_incomplete";
  reportSend?: Omit<NonNullable<AutomationDefinitionResultRepairState["reportSend"]>, "reportDeliveryKey">;
}): Promise<boolean> {
  const orgId = required(input.orgId, "org id");
  const runId = required(input.runId, "run id");
  if (input.reason !== "turn_failed" && input.reason !== "delivery_incomplete") throw new Error("repair reason is invalid");
  if (input.reportSend !== undefined && (input.reason !== "delivery_incomplete"
    || [input.reportSend.destinationId,input.reportSend.connection,input.reportSend.tool,input.reportSend.target,input.reportSend.subject,input.reportSend.report]
      .some(value => typeof value !== "string" || !value.trim())
    || !input.reportSend.arguments || typeof input.reportSend.arguments !== "object" || Array.isArray(input.reportSend.arguments)
    || ["destinationId", "connection", "tool", "target", "subject", "report"].some(key => !Object.hasOwn(input.reportSend!, key)))) {
    throw new Error("report send continuation is invalid");
  }
  const taskOutcome = input.reportSend?.taskOutcome;
  if (taskOutcome !== undefined && (!taskOutcome || !["completed", "failed"].includes(taskOutcome.status)
    || (taskOutcome.status === "completed" ? taskOutcome.errorCode !== null : typeof taskOutcome.errorCode !== "string" || !taskOutcome.errorCode.trim())
    || taskOutcome.blocker !== undefined && !["missing_connection", "missing_input", "source_unavailable"].includes(taskOutcome.blocker))) {
    throw new Error("report task outcome is invalid");
  }
  const reportSend = input.reportSend === undefined ? null : { ...input.reportSend,
    report: boundedAutomationReport(input.reportSend.report), arguments: reportSenderTemplate(input.reportSend.arguments) };
  return transaction(async client => {
    await lockDefinitionForRun(client, orgId, runId);
    const rows = await client.query(
      `UPDATE automation_definition_runs
          SET status='queued',session_id=NULL,started_at=NULL,finished_at=NULL,lease_token=NULL,lease_until=NULL,
              error_code=NULL,error_message=NULL,result_repair_attempts=result_repair_attempts+1,
              result_repair_reason=$5,result_repair_message=$4,
              -- Sends the first attempt made still count for this run: the
              -- next claim moves claim_recorded_at, so the start is kept here.
              result_repair_state=jsonb_set(
                CASE WHEN session_id IS NULL THEN COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)
                  ELSE jsonb_set(COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb),'{priorSessionId}',to_jsonb(session_id),true) END,
                '{sendsSince}',to_jsonb(COALESCE(result_repair_state->>'sendsSince',to_char(COALESCE(claim_recorded_at,started_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))),true)
                || CASE WHEN $6::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
                  'reportSend',$6::jsonb||jsonb_build_object('reportDeliveryKey','automation-definition:'||run_id||':'||($6::jsonb->>'destinationId'),
                    'report',CASE WHEN result_repair_state->'reportSend'->>'reportDeliveryKey'='automation-definition:'||run_id||':'||(result_repair_state->'reportSend'->>'destinationId')
                      AND jsonb_typeof(result_repair_state->'reportSend'->'report')='string' THEN result_repair_state->'reportSend'->'report' ELSE $6::jsonb->'report' END)
                    || CASE WHEN result_repair_state->'reportSend' ? 'taskOutcome' THEN jsonb_build_object('taskOutcome',result_repair_state->'reportSend'->'taskOutcome') ELSE '{}'::jsonb END,
                  'reportDeliveryVersion',1,'reportSendDestinations',COALESCE(result_repair_state->'reportSendDestinations','{}'::jsonb)
                    ||jsonb_build_object('automation-definition:'||run_id||':'||($6::jsonb->>'destinationId'),$6::jsonb-'report'-'arguments')) END
        WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
          AND (result_repair_attempts=0 OR ($5='delivery_incomplete' AND $6::jsonb IS NOT NULL
            AND NOT (COALESCE(result_repair_state->'reportSendDestinations','{}'::jsonb) ? ('automation-definition:'||run_id||':'||($6::jsonb->>'destinationId')))
            AND (result_repair_state->'reportSend'->>'reportDeliveryKey') IS DISTINCT FROM ('automation-definition:'||run_id||':'||($6::jsonb->>'destinationId'))))
          AND access_wait_execution_id IS NULL AND error_code IS NULL
          AND ($5<>'turn_failed' OR COALESCE((result_repair_state->>'writeAttempted')::boolean,false)=false)
        RETURNING run_id`,
      [orgId, runId, required(input.leaseToken, "lease token"), required(input.message, "repair message").slice(0, 1000), input.reason,
        reportSend === null ? null : JSON.stringify(reportSend)]
    );
    return rows.rows.length === 1;
  });
}

/** A run whose turn failed before it asked for any tool call goes back to the queue once. */
export async function requeueAutomationDefinitionRunAfterTurnFailure(input: {
  orgId: string; runId: string; leaseToken: string; message: string;
}): Promise<boolean> {
  return requeueAutomationDefinitionRun({ ...input, message: input.message.slice(0, 500), reason: "turn_failed" });
}

export async function markAutomationDefinitionRunWaiting(input: {
  orgId: string; runId: string; leaseToken: string; errorCode: "input_requested" | "authorization_required";
}): Promise<boolean> {
  const rows = await query(
    `UPDATE automation_definition_runs SET error_code=$4,lease_until=NULL,
        input_wait_expires_at=COALESCE(input_wait_expires_at,now()+make_interval(secs=>$5::int))
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 RETURNING run_id`,
    [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"), input.errorCode,
      automationInputWaitLimitSeconds()]
  );
  return rows.length === 1;
}

export async function attachAutomationDefinitionSession(input: { orgId: string; runId: string; leaseToken?: string; sessionId: string }): Promise<boolean> {
  const orgId = required(input.orgId, "org id");
  const runId = required(input.runId, "run id");
  const sessionId = required(input.sessionId, "session id");
  if (input.leaseToken === undefined) {
    const rows = await query(
      `UPDATE automation_definition_runs SET session_id=$3,
          result_repair_state=COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)
        WHERE org_id=$1 AND run_id=$2 AND status='running' AND (session_id IS NULL OR session_id=$3) RETURNING run_id`,
      [orgId, runId, sessionId]
    );
    return rows.length === 1;
  }
  const rows = await query(
    `UPDATE automation_definition_runs SET session_id=$4,
        result_repair_state=COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
        AND (session_id IS NULL OR session_id=$4) RETURNING run_id`,
    [orgId, runId, required(input.leaseToken, "lease token"), sessionId]
  );
  return rows.length === 1;
}

export async function saveAutomationDefinitionResultRepairState(input: {
  orgId: string;
  runId: string;
  leaseToken: string;
  recoveryState: AutomationDefinitionResultRepairState;
}): Promise<boolean> {
  if (input.recoveryState?.version !== 1 || typeof input.recoveryState.writeAttempted !== "boolean") {
    throw new Error("agent result repair state is invalid");
  }
  /* The token is the ownership proof; a still-owned run whose lease lapsed
     keeps its pending writes instead of dying on a late heartbeat. */
  const rows = await query(
    `UPDATE automation_definition_runs SET result_repair_state=($4::jsonb-'sendsSince'-'reportDeliveryVersion'-'reportSendDestinations'-'reportSend'-'readOnlyActionCallIds'-'repairCounts'-'pendingConnectorWrites'-'unkeyedConnectorWrites'-'connectorOperations'-'pendingConnectorReads'-'providerRefusals'-'releasedConnectorWrites') ||
        CASE WHEN result_repair_state ? 'sendsSince' THEN jsonb_build_object('sendsSince',result_repair_state->'sendsSince') ELSE '{}'::jsonb END ||
        CASE WHEN result_repair_state ? 'reportDeliveryVersion' THEN jsonb_build_object('reportDeliveryVersion',result_repair_state->'reportDeliveryVersion') ELSE '{}'::jsonb END ||
        CASE WHEN result_repair_state ? 'reportSendDestinations' THEN jsonb_build_object('reportSendDestinations',result_repair_state->'reportSendDestinations') ELSE '{}'::jsonb END ||
        CASE WHEN result_repair_state ? 'reportSend' THEN jsonb_build_object('reportSend',result_repair_state->'reportSend') ELSE '{}'::jsonb END ||
        (SELECT CASE WHEN count(*)>0 THEN jsonb_build_object('readOnlyActionCallIds',jsonb_agg(id)) ELSE '{}'::jsonb END
          FROM jsonb_array_elements_text(COALESCE(result_repair_state->'readOnlyActionCallIds','[]'::jsonb)) AS reads(id)
          WHERE $4::jsonb->'pendingWriteRequirements'->id->>'operationFingerprint'
            = result_repair_state->'pendingWriteRequirements'->id->>'operationFingerprint')
        || CASE WHEN result_repair_state ? 'pendingConnectorWrites'
          THEN jsonb_build_object('pendingConnectorWrites',result_repair_state->'pendingConnectorWrites') ELSE '{}'::jsonb END
        || CASE WHEN result_repair_state ? 'connectorOperations' THEN jsonb_build_object('connectorOperations',result_repair_state->'connectorOperations') ELSE '{}'::jsonb END
        || CASE WHEN result_repair_state ? 'pendingConnectorReads' THEN jsonb_build_object('pendingConnectorReads',result_repair_state->'pendingConnectorReads') ELSE '{}'::jsonb END
        || CASE WHEN result_repair_state ? 'providerRefusals' THEN jsonb_build_object('providerRefusals',result_repair_state->'providerRefusals') ELSE '{}'::jsonb END
        || CASE WHEN result_repair_state ? 'releasedConnectorWrites' THEN jsonb_build_object('releasedConnectorWrites',result_repair_state->'releasedConnectorWrites') ELSE '{}'::jsonb END
        || CASE WHEN result_repair_state ? 'unkeyedConnectorWrites'
          THEN jsonb_build_object('unkeyedConnectorWrites',result_repair_state->'unkeyedConnectorWrites') ELSE '{}'::jsonb END
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
      RETURNING run_id`,
    [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"), JSON.stringify(input.recoveryState)]
  );
  return rows.length === 1;
}

/** Persist execution receipts independently of model/channel snapshots. */
async function saveConnectorJournal(client: PoolClient, input: { orgId: string; runId: string; leaseToken: string },
  journal: Record<string, AutomationConnectorOperation>, writeCallIds?: string[]): Promise<boolean> {
  const saved = await client.query(`UPDATE automation_definition_runs SET result_repair_state=
    (COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)-'pendingConnectorWrites'-'unkeyedConnectorWrites'-'connectorOperations')
      || jsonb_build_object('connectorOperations',$4::jsonb,'version',1,'writeAttempted',true)
      || CASE WHEN $5::text[] IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('readOnlyActionCallIds',
        COALESCE(result_repair_state->'readOnlyActionCallIds','[]'::jsonb)-$5::text[]) END
    WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 RETURNING run_id`,
  [input.orgId, input.runId, input.leaseToken, JSON.stringify(journal), writeCallIds ?? null]);
  return saved.rowCount === 1;
}

function pendingConnectorReads(state: AutomationDefinitionResultRepairState | null): NonNullable<AutomationDefinitionResultRepairState["pendingConnectorReads"]> | null {
  const reads = state?.pendingConnectorReads;
  if (reads === undefined) return {};
  if (reads === null || typeof reads !== "object" || Array.isArray(reads)) return null;
  return Object.values(reads).every(read => read !== null && typeof read === "object"
    && typeof read.connection === "string" && read.connection.length > 0
    && typeof read.claimId === "string" && read.claimId.length > 0
    && typeof read.outerCallId === "string" && read.outerCallId.length > 0) ? reads : null;
}

/** A read must finish before a write on the same account can depend on it.
 * Persist before dispatch so crashes, parallel calls and swallowed errors cannot bypass recovery. */
export async function beginAutomationDefinitionConnectorRead(input: {
  orgId: string; runId: string; leaseToken: string; operationFingerprint: string;
  connection: string; claimId: string; outerCallId: string;
}): Promise<boolean> {
  return transaction(async client => {
    await lockDefinitionForRun(client, input.orgId, input.runId);
    const run = (await client.query<{ result_repair_state: AutomationDefinitionResultRepairState | null }>(
      `SELECT result_repair_state FROM automation_definition_runs
       WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 FOR UPDATE`,
      [input.orgId, input.runId, input.leaseToken])).rows[0];
    if (!run) return false;
    const reads = pendingConnectorReads(run.result_repair_state);
    if (reads === null || Object.keys(reads).length >= 32 && !Object.hasOwn(reads, input.operationFingerprint)) return false;
    const saved = await client.query(`UPDATE automation_definition_runs SET result_repair_state=jsonb_set(
      COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb),'{pendingConnectorReads}',$4::jsonb)
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 RETURNING run_id`,
    [input.orgId, input.runId, input.leaseToken, JSON.stringify({ ...reads, [input.operationFingerprint]: {
      connection: input.connection, claimId: input.claimId, outerCallId: input.outerCallId
    } })]);
    return saved.rowCount === 1;
  });
}

/** Acknowledge a successful response on the active lease without clearing a newer parallel attempt. */
export async function completeAutomationDefinitionConnectorRead(input: {
  orgId: string; runId: string; leaseToken: string; operationFingerprint: string; claimId: string;
}): Promise<boolean> {
  const rows = await query(`UPDATE automation_definition_runs SET result_repair_state=CASE
    WHEN result_repair_state->'pendingConnectorReads'->$4::text->>'claimId'=$5 THEN jsonb_set(
      result_repair_state,'{pendingConnectorReads}',(result_repair_state->'pendingConnectorReads')-$4::text)
    ELSE result_repair_state END
    WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
    RETURNING run_id`,
  [input.orgId, input.runId, input.leaseToken, input.operationFingerprint, input.claimId]);
  return rows.length === 1;
}

/** One operation record owns dispatch, outcome and recovery replay. An
 * uncertain unkeyed operation keeps its receipt across calls, leases and later
 * occurrences. This exact-operation fence does not infer semantic independence
 * from different arguments; the task must inspect related uncertain writes. */
export async function claimAutomationDefinitionConnectorWrite(input: {
  orgId: string; runId: string; leaseToken: string; operationFingerprint: string; logicalFingerprint?: string;
  claimId: string; outerCallId: string; keyed: boolean; connection?: string; tool?: string; reportDeliveryKey?: string;
  /** An older approval may have written before the report slot namespace existed. */
  legacyReport?: boolean;
}): Promise<{ status: "claimed" } | { status: "replayed"; result: unknown } | { status: "blocked" } | { status: "read_required"; callId?: string }> {
  return transaction(async client => {
    await lockDefinitionForRun(client, input.orgId, input.runId);
    const run = (await client.query<{ agent_id: string; result_repair_state: AutomationDefinitionResultRepairState; result_repair_attempts: number }>(
      `SELECT agent_id,result_repair_state,result_repair_attempts FROM automation_definition_runs
       WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 FOR UPDATE`,
      [input.orgId, input.runId, input.leaseToken])).rows[0];
    if (!run) return { status: "blocked" };
    const journal = automationConnectorJournal(run.result_repair_state);
    const fingerprint = input.logicalFingerprint ?? input.operationFingerprint;
    const prior = journal[input.operationFingerprint];
    const matches = Object.values(journal).filter(operation => operation.state === "confirmed"
      && operation.operationFingerprint === fingerprint && operation.keyed === input.keyed && operation.reportDeliveryKey === input.reportDeliveryKey);
    const exact = prior?.state === "confirmed" ? prior : matches.find(operation =>
      Object.hasOwn(operation.replayClaims ?? {}, input.operationFingerprint));
    const available = matches.filter(operation => input.keyed || operation.repairAttempt < run.result_repair_attempts
      && !Object.values(operation.replayClaims ?? {}).includes(run.result_repair_attempts));
    // JSONB object iteration does not retain dispatch order. Older receipts
    // without an order are reusable only when their match is unambiguous.
    if (!exact && !input.keyed && available.length > 1
      && (available.some(operation => operation.sequence === undefined)
        || new Set(available.map(operation => operation.sequence)).size !== available.length)) return { status: "blocked" };
    const confirmed = exact ?? available.sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))[0];
    if (confirmed) {
      let changed = false;
      if (confirmed === prior && input.reportDeliveryKey && confirmed.reportDeliveryKey === undefined) {
        confirmed.reportDeliveryKey = input.reportDeliveryKey;
        changed = true;
      }
      if (!input.keyed && confirmed.repairAttempt < run.result_repair_attempts
        && confirmed.replayClaims?.[input.operationFingerprint] !== run.result_repair_attempts) {
        confirmed.replayClaims ??= Object.create(null) as Record<string, number>;
        confirmed.replayClaims[input.operationFingerprint] = run.result_repair_attempts;
        changed = true;
      }
      if (input.keyed && confirmed.keyed) {
        const unanswered = Object.values(journal).filter(operation => operation.keyed && operation.state === "pending"
          && operation.operationFingerprint === fingerprint && operation.reportDeliveryKey === input.reportDeliveryKey);
        for (const operation of unanswered) { operation.state = "confirmed"; operation.result = confirmed.result; }
        changed ||= unanswered.length > 0;
      }
      if (changed && !await saveConnectorJournal(client, input, journal)) return { status: "blocked" };
      return { status: "replayed", result: confirmed.result };
    }
    // The approval row can lag the provider receipt. Check under this same
    // dispatch lock, so a concurrent confirmation cannot race an upgrade resend.
    if (input.legacyReport && Object.values(journal).some(operation => operation.state === "confirmed"
      && operation.operationFingerprint === fingerprint)) return { status: "blocked" };
    const reads = pendingConnectorReads(run.result_repair_state);
    if (reads === null) return { status: "read_required" };
    const unread = Object.values(reads).find(read => input.connection === undefined || read.connection === input.connection);
    if (unread) return { status: "read_required", callId: unread.outerCallId };
    // Known uncertain sends fence their operation. Legacy receipts without an
    // identifiable operation cannot establish that a new write is independent.
    // Only plainly settled journals skip normalization. Other shapes, including
    // optional replay metadata, retain the normalizer's conservative fallback.
    const states = await client.query<{ result_repair_state: unknown }>(`SELECT result_repair_state
      FROM automation_definition_runs WHERE org_id=$1 AND agent_id=$2
        AND result_repair_state ?| ARRAY['connectorOperations','unkeyedConnectorWrites','pendingConnectorWrites']
        AND (COALESCE(result_repair_state->'unkeyedConnectorWrites','{}'::jsonb)<>'{}'::jsonb
          OR COALESCE(result_repair_state->'pendingConnectorWrites','{}'::jsonb)<>'{}'::jsonb
          OR jsonb_typeof(result_repair_state->'connectorOperations') IS DISTINCT FROM 'object'
          OR EXISTS (
            SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(result_repair_state->'connectorOperations')='object'
              THEN result_repair_state->'connectorOperations' ELSE '{}'::jsonb END) operation
            WHERE (jsonb_typeof(operation.value)='object' AND operation.value->>'state'='confirmed'
              AND jsonb_typeof(operation.value->'claimId')='string'
              AND jsonb_typeof(operation.value->'outerCallId')='string'
              AND jsonb_typeof(operation.value->'operationFingerprint')='string'
              AND jsonb_typeof(operation.value->'keyed')='boolean'
              AND (NOT (operation.value ? 'reportDeliveryKey') OR (jsonb_typeof(operation.value->'reportDeliveryKey')='string'
                AND operation.value->>'reportDeliveryKey'<>''))
              AND NOT (operation.value ? 'replayClaims')
              AND CASE WHEN jsonb_typeof(operation.value->'repairAttempt')='number' THEN
                (operation.value->>'repairAttempt')::numeric BETWEEN 0 AND 9007199254740991
                AND trunc((operation.value->>'repairAttempt')::numeric)=(operation.value->>'repairAttempt')::numeric
                ELSE false END
              AND (NOT (operation.value ? 'sequence') OR CASE WHEN jsonb_typeof(operation.value->'sequence')='number' THEN
                (operation.value->>'sequence')::numeric BETWEEN 0 AND 9007199254740991
                AND trunc((operation.value->>'sequence')::numeric)=(operation.value->>'sequence')::numeric
                ELSE false END)) IS NOT TRUE))`,
    [input.orgId, run.agent_id]);
    if (states.rows.some(row => Object.values(automationConnectorJournal(row.result_repair_state)).some(operation =>
      operation.state === "pending" && !operation.keyed && (operation.operationFingerprint === fingerprint
        || operation.operationFingerprint.startsWith("legacy:") || operation.claimId === "legacy")))) {
      return { status: "blocked" };
    }
    // A native key permits a retry, but preserves the earlier pending record
    // until a confirmed response arrives. A refused retry proves nothing about it.
    if (prior?.state === "pending") return { status: "blocked" };
    const pending = Object.values(journal).filter(operation => operation.state === "pending");
    if (new Set(pending.map(operation => operation.operationFingerprint)).size >= 32
      && !pending.some(operation => operation.keyed && input.keyed && operation.operationFingerprint === fingerprint)) return { status: "blocked" };
    journal[input.operationFingerprint] = { claimId: input.claimId, outerCallId: input.outerCallId,
      operationFingerprint: fingerprint, keyed: input.keyed, repairAttempt: run.result_repair_attempts,
      ...(input.reportDeliveryKey === undefined ? {} : { reportDeliveryKey: input.reportDeliveryKey }),
      sequence: Object.values(journal).reduce((last, operation) => Math.max(last, operation.sequence ?? 0), 0) + 1, state: "pending",
      ...(input.connection && input.tool ? { label: { connection: input.connection.slice(0, 300), tool: input.tool.slice(0, 300) } } : {}) };
    return await saveConnectorJournal(client, input, journal, [input.outerCallId, `${input.outerCallId}:${fingerprint}`])
      ? { status: "claimed" } : { status: "blocked" };
  });
}

/**
 * An owner checked the provider and says a held change was not sent, or was
 * done. Nothing else can settle a receipt whose outcome the runtime could not
 * confirm, and while it is pending it fences the same change in every later
 * run of the agent. Only a finished run's receipt can be released, and the
 * decision stays on the run as `releasedConnectorWrites`.
 */
export async function releaseAutomationDefinitionHeldWrite(input: {
  orgId: string; automationId: string; runId: string; operation: string; outcome: "not_sent" | "done"; releasedBy: string;
}): Promise<"released" | "not_found" | "run_active"> {
  if (input.outcome !== "not_sent" && input.outcome !== "done") throw new Error("release outcome is invalid");
  return transaction(async client => {
    await lockDefinitionForRun(client, input.orgId, input.runId);
    const run = (await client.query<{ status: string; result_repair_state: unknown }>(`SELECT status,result_repair_state
      FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 AND agent_id=$3 FOR UPDATE`,
    [input.orgId, input.runId, input.automationId])).rows[0];
    if (!run) return "not_found";
    if (run.status === "queued" || run.status === "running") return "run_active";
    if (!automationHeldWrites(run.result_repair_state).some(held => held.operation === input.operation)) return "not_found";
    const journal = automationConnectorJournal(run.result_repair_state);
    const released = journal[input.operation]!;
    delete journal[input.operation];
    const previous = (run.result_repair_state as { releasedConnectorWrites?: unknown } | null)?.releasedConnectorWrites;
    const history = [...(Array.isArray(previous) ? previous : []), { operation: input.operation, label: released.label ?? null,
      outcome: input.outcome, releasedBy: input.releasedBy.slice(0, 200), releasedAt: new Date().toISOString() }].slice(-50);
    const saved = await client.query(`UPDATE automation_definition_runs SET result_repair_state=
      (COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)-'pendingConnectorWrites'-'unkeyedConnectorWrites'-'connectorOperations'-'releasedConnectorWrites')
        || jsonb_build_object('connectorOperations',$4::jsonb,'releasedConnectorWrites',$5::jsonb,'version',1,'writeAttempted',true)
      WHERE org_id=$1 AND run_id=$2 AND agent_id=$3 RETURNING run_id`,
    [input.orgId, input.runId, input.automationId, JSON.stringify(journal), JSON.stringify(history)]);
    return saved.rowCount === 1 ? "released" : "not_found";
  });
}

/** Every change the agent's finished runs left held, newest run first, for the owner to check and release. */
export async function listAutomationDefinitionHeldWrites(input: { orgId: string; automationId: string | readonly string[] }): Promise<{
  automationId: string; runId: string; finishedAt: Date | null; operation: string; label: { connection: string; tool: string } | null;
}[]> {
  const ids = typeof input.automationId === "string" ? [input.automationId] : input.automationId;
  if (ids.length === 0) return [];
  const rows = await query<{ agent_id: string; run_id: string; finished_at: Date | null; result_repair_state: unknown }>(`SELECT agent_id,run_id,finished_at,
    (SELECT jsonb_object_agg(section.key, CASE WHEN jsonb_typeof(section.value)<>'object' THEN 'null'::jsonb ELSE
      COALESCE((SELECT jsonb_object_agg(entry.key, CASE
        WHEN section.key='pendingConnectorWrites' THEN CASE WHEN jsonb_typeof(entry.value)='string' THEN entry.value ELSE 'null'::jsonb END
        WHEN jsonb_typeof(entry.value)<>'object' THEN 'null'::jsonb
        ELSE entry.value-'result'
        END) FROM jsonb_each(section.value) entry(key,value)), '{}'::jsonb) END)
      FROM jsonb_each(CASE WHEN jsonb_typeof(result_repair_state)='object' THEN result_repair_state ELSE '{}'::jsonb END) section(key,value)
      WHERE section.key IN ('connectorOperations','unkeyedConnectorWrites','pendingConnectorWrites')) AS result_repair_state
    FROM automation_definition_runs WHERE org_id=$1 AND agent_id=ANY($2::text[]) AND status IN ('completed','failed')
      AND ${AUTOMATION_HELD_WRITE_CANDIDATE_SQL}
    ORDER BY created_at DESC`, [input.orgId, ids]);
  return rows.flatMap(row => automationHeldWrites(row.result_repair_state).map(held =>
    ({ automationId: row.agent_id, runId: row.run_id, finishedAt: row.finished_at, operation: held.operation, label: held.label })));
}

/** A provider refused one of this run's calls (401, 403 or 429) after the host proved it did nothing. Kept for the run history. */
export async function recordAutomationDefinitionProviderRefusal(input: {
  orgId: string; runId: string; leaseToken: string; connection: string; tool: string; status: number;
}): Promise<boolean> {
  const entry = { connection: input.connection.slice(0, 300), tool: input.tool.slice(0, 300), status: input.status, at: new Date().toISOString() };
  const saved = await query(`UPDATE automation_definition_runs SET result_repair_state=
    COALESCE(result_repair_state,'{"version":1,"writeAttempted":false}'::jsonb)
      || jsonb_build_object('providerRefusals', COALESCE(result_repair_state->'providerRefusals','[]'::jsonb) || jsonb_build_array($4::jsonb))
    WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
      AND jsonb_array_length(COALESCE(result_repair_state->'providerRefusals','[]'::jsonb)) < 20 RETURNING run_id`,
  [input.orgId, input.runId, input.leaseToken, JSON.stringify(entry)]);
  return saved.length === 1;
}

/** Only the winning dispatch may settle its receipt. A keyed retry may settle
 * the same logical operation; an unsent retry never clears an earlier send. */
export async function settleAutomationDefinitionConnectorWrite(input: {
  orgId: string; runId: string; leaseToken: string; operationFingerprint: string; claimId: string;
  outcome: "confirmed" | "not_started"; result?: unknown;
}): Promise<boolean> {
  if (input.outcome !== "confirmed" && input.outcome !== "not_started") throw new Error("operation outcome is invalid");
  return transaction(async client => {
    await lockDefinitionForRun(client, input.orgId, input.runId);
    const run = (await client.query<{ result_repair_state: unknown }>(`SELECT result_repair_state FROM automation_definition_runs
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 FOR UPDATE`,
    [input.orgId, input.runId, input.leaseToken])).rows[0];
    if (!run) return false;
    const journal = automationConnectorJournal(run.result_repair_state);
    const operation = journal[input.operationFingerprint];
    if (!operation || operation.state !== "pending" || operation.claimId !== input.claimId) return false;
    if (input.outcome === "not_started") delete journal[input.operationFingerprint];
    else {
      for (const candidate of Object.values(journal)) {
        if (candidate === operation || operation.keyed && candidate.keyed
          && candidate.reportDeliveryKey === operation.reportDeliveryKey
          && candidate.operationFingerprint === operation.operationFingerprint && candidate.state === "pending") {
          candidate.state = "confirmed";
          candidate.result = input.result;
        }
      }
    }
    return saveConnectorJournal(client, input, journal);
  });
}

/** Retains live read classification for checkpoints made by older workflows.
 * Write callers use the same operation journal as the dispatch boundary. */
export async function recordAutomationDefinitionOperationEffect(input: {
  orgId: string; runId: string; leaseToken: string; callId: string; operationFingerprint: string; effect: "read" | "write";
}): Promise<boolean> {
  if (input.effect === "write") {
    return transaction(async client => {
      await lockDefinitionForRun(client, input.orgId, input.runId);
      const run = (await client.query<{ result_repair_state: unknown; result_repair_attempts: number }>(`SELECT result_repair_state,result_repair_attempts
        FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 FOR UPDATE`,
      [input.orgId, input.runId, input.leaseToken])).rows[0];
      if (!run) return false;
      const journal = automationConnectorJournal(run.result_repair_state);
      const id = `receipt:${input.operationFingerprint}`;
      journal[id] ??= { claimId: input.callId, outerCallId: input.callId, operationFingerprint: input.operationFingerprint,
        keyed: true, repairAttempt: run.result_repair_attempts, state: "pending" };
      return saveConnectorJournal(client, input, journal, [input.callId]);
    });
  }
  if (input.effect !== "read") throw new Error("operation effect is invalid");
  const rows = await query(`UPDATE automation_definition_runs SET result_repair_state=jsonb_set(
    result_repair_state,'{readOnlyActionCallIds}',COALESCE(result_repair_state->'readOnlyActionCallIds','[]'::jsonb) || jsonb_build_array($4::text))
    WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3
      AND result_repair_state->'pendingWriteRequirements'->$4->>'operationFingerprint'=$5
      AND result_repair_state->'pendingWriteRequirements'->$4->>'browser'='false'
      AND NOT COALESCE(result_repair_state->'readOnlyActionCallIds','[]'::jsonb) ? $4
      AND jsonb_array_length(COALESCE(result_repair_state->'readOnlyActionCallIds','[]'::jsonb))<64 RETURNING run_id`,
  [input.orgId, input.runId, input.leaseToken, input.callId, input.operationFingerprint]);
  return rows.length === 1;
}

/** A saved outer Executor response is trusted runtime evidence too. This only
 * settles records for that exact call, or a native-keyed retry of its operation. */
export async function settleAutomationDefinitionOperation(input: {
  orgId: string; runId: string; leaseToken: string; operationFingerprint: string;
  callId: string; outcome: "confirmed" | "not_started"; result?: unknown;
}): Promise<boolean> {
  if (input.outcome !== "confirmed" && input.outcome !== "not_started") throw new Error("operation outcome is invalid");
  return transaction(async client => {
    await lockDefinitionForRun(client, input.orgId, input.runId);
    const run = (await client.query<{ result_repair_state: unknown }>(`SELECT result_repair_state FROM automation_definition_runs
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 FOR UPDATE`,
    [input.orgId, input.runId, input.leaseToken])).rows[0];
    if (!run) return false;
    const journal = automationConnectorJournal(run.result_repair_state);
    let changed = false;
    const identities = new Set(Object.values(journal).filter(operation => operation.outerCallId === input.callId
      && operation.operationFingerprint === input.operationFingerprint).map(operation => operation.reportDeliveryKey));
    if (identities.size > 1) return false;
    const reportDeliveryKey = identities.values().next().value;
    for (const [id, operation] of Object.entries(journal)) {
      if (operation.operationFingerprint !== input.operationFingerprint || operation.state !== "pending"
        || operation.reportDeliveryKey !== reportDeliveryKey
        || !operation.keyed && operation.outerCallId !== input.callId) continue;
      if (input.outcome === "confirmed") { operation.state = "confirmed"; operation.result = input.result; changed = true; }
      else if (operation.outerCallId === input.callId) { delete journal[id]; changed = true; }
    }
    if (input.outcome === "not_started" && !changed) return false;
    return saveConnectorJournal(client, input, journal);
  });
}

/** The connector operations a run's provider confirmed, by operation fingerprint. */
export async function confirmedAutomationOperationFingerprints(orgId: string, runId: string): Promise<Set<string>> {
  const rows = await query<{ result_repair_state: unknown }>(
    "SELECT result_repair_state FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2", [orgId, runId]);
  return new Set(Object.values(automationConnectorJournal(rows[0]?.result_repair_state))
    .filter(operation => operation.state === "confirmed").map(operation => operation.operationFingerprint));
}

export function hasPendingAutomationConnectorWrites(state: unknown): boolean {
  return Object.values(automationConnectorJournal(state)).some(operation => operation.state === "pending");
}

export function hasPendingUnkeyedAutomationConnectorWrites(state: unknown): boolean {
  return Object.values(automationConnectorJournal(state)).some(operation => operation.state === "pending" && !operation.keyed);
}

export async function parkAutomationDefinitionAccessWait(input: {
  orgId: string; runId: string; leaseToken: string; sessionId: string; executionId: string;
}): Promise<boolean> {
  return transaction(async client => {
    await lockDefinitionForRun(client, required(input.orgId, "org id"), required(input.runId, "run id"));
    const rows = await client.query(
      `UPDATE automation_definition_runs r SET access_wait_execution_id=$5,lease_until=now()+interval '10 minutes',
          input_wait_expires_at=CASE WHEN r.access_wait_execution_id=$5 THEN r.input_wait_expires_at ELSE now()+make_interval(secs=>$7::int) END
        WHERE r.org_id=$1 AND r.run_id=$2 AND r.status='running' AND r.lease_token=$3 AND r.session_id=$4
          AND EXISTS (SELECT 1 FROM executor_runs e WHERE e.org_id=r.org_id AND e.execution_id=$5
            AND e.source_session_id=r.session_id AND e.state='awaiting_approval'
            AND e.approval_principal->>'principalType'='service' AND e.approval_principal->>'authenticator'='automation'
            AND e.approval_principal->'attributes'->>'automationRevisionId'='direct'
            AND e.approval_principal->'attributes'->>'orgId'=r.org_id
            AND e.approval_principal->'attributes'->>'automationId'=r.agent_id
            AND e.approval_principal->'attributes'->>'runId'=r.run_id
            AND e.approval_principal->'attributes'->>'automationLeaseProof'=$6)
        RETURNING r.run_id`,
      [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"),
        required(input.sessionId, "session id"), required(input.executionId, "execution id"),
        createHash("sha256").update(input.leaseToken).digest("hex"), AUTOMATION_ACCESS_WAIT_LIMIT_SECONDS]
    );
    return rows.rows.length === 1;
  });
}

export async function resumeAutomationDefinitionAccessWait(input: {
  orgId: string; runId: string; leaseToken: string; sessionId: string; executionId: string;
}): Promise<boolean> {
  return transaction(async client => {
    await lockDefinitionForRun(client, required(input.orgId, "org id"), required(input.runId, "run id"));
    const rows = await client.query<{ agent_id: string }>(
      `UPDATE automation_definition_runs SET access_wait_execution_id=NULL,input_wait_expires_at=NULL,lease_until=now()+interval '10 minutes'
        WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 AND session_id=$4
          AND access_wait_execution_id=$5 RETURNING agent_id`,
      [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"),
        required(input.sessionId, "session id"), required(input.executionId, "execution id")]
    );
    if (!rows.rows[0]) return false;
    await stampAutomationRunResolution(client, input.orgId, rows.rows[0].agent_id, input.runId);
    return true;
  });
}

export async function closeAutomationDefinitionAccessWait(input: {
  orgId: string; runId: string; leaseToken: string; sessionId: string; executionId: string; deliveryEnvironment?: string;
}): Promise<boolean> {
  return transaction(async client => {
    await lockDefinitionForRun(client, required(input.orgId, "org id"), required(input.runId, "run id"));
    const rows = await client.query<DefinitionRunRow>(
      `UPDATE automation_definition_runs r SET access_wait_execution_id=NULL,status='failed',finished_at=now(),
          error_code='automation_cancelled',error_message='The unfinished permission request ended without approval.',
          input_wait_cancellation=(SELECT jsonb_build_object('turnId',e.source_turn_id) FROM executor_runs e
            WHERE e.org_id=r.org_id AND e.execution_id=$5 AND e.source_session_id=r.session_id AND e.source_turn_id IS NOT NULL LIMIT 1)
        WHERE r.org_id=$1 AND r.run_id=$2 AND r.status='running' AND r.lease_token=$3 AND r.session_id=$4
          AND r.access_wait_execution_id=$5
          AND EXISTS (SELECT 1 FROM executor_runs e WHERE e.org_id=r.org_id AND e.execution_id=$5
            AND e.source_session_id=r.session_id AND e.state='declined'
            AND (e.approval_cancelled_at IS NOT NULL OR (e.approval_decision='decline' AND e.renewal_call_id IS NULL)
              OR (e.approval_decision IS NULL AND e.renewal_call_id IS NULL AND e.approval_resume_settled_at IS NOT NULL
                AND e.approval_expires_at<=clock_timestamp()))
            AND e.approval_principal->>'principalType'='service' AND e.approval_principal->>'authenticator'='automation'
            AND e.approval_principal->'attributes'->>'automationRevisionId'='direct'
            AND e.approval_principal->'attributes'->>'orgId'=r.org_id
            AND e.approval_principal->'attributes'->>'automationId'=r.agent_id
            AND e.approval_principal->'attributes'->>'runId'=r.run_id
            AND e.approval_principal->'attributes'->>'automationLeaseProof'=$6)
        RETURNING r.*`,
      [required(input.orgId, "org id"), required(input.runId, "run id"), required(input.leaseToken, "lease token"),
        required(input.sessionId, "session id"), required(input.executionId, "execution id"),
        createHash("sha256").update(input.leaseToken).digest("hex")]
    );
    if (!rows.rows[0]) return false;
    if (await settleClosedReportWait(client, rows.rows[0], new Date(), "decline", input.deliveryEnvironment)) return true;
    await recordAutomationDefinitionRunOutcome(client, { orgId: input.orgId, automationId: rows.rows[0].agent_id,
      runId: input.runId, status: "failed", errorCode: "automation_cancelled" });
    await client.query(`INSERT INTO automation_definition_health (org_id,agent_id,resolved_at)
      VALUES ($1,$2,clock_timestamp()) ON CONFLICT (org_id,agent_id) DO UPDATE SET resolved_at=clock_timestamp(),updated_at=now()`,
    [input.orgId, rows.rows[0].agent_id]);
    return true;
  });
}

/**
 * A wait for a person with no connector record behind it: a token-limit card,
 * a question, or a card type Puffle has not seen. It shares the run column the
 * connector wait uses, so the schedule and the recovery sweep already treat the
 * run as parked, and tells the two apart by this prefix. One wait covers every
 * card the turn raised at once, named by the sorted request ids.
 */
export const AUTOMATION_INPUT_WAIT_PREFIX = "input:";
/** A card nobody answers fails the run after this long, so the agent never stalls silently. It also bounds an authorization request. */
export const AUTOMATION_INPUT_WAIT_LIMIT_SECONDS = 6 * 60 * 60;
const MIN_INPUT_WAIT_SECONDS = 60;
const MAX_INPUT_WAIT_SECONDS = 7 * 24 * 60 * 60;

/**
 * How long a run waits for a person's answer. A deployment may set
 * PUFFLE_AGENT_INPUT_WAIT_SECONDS between one minute and seven days; anything
 * else keeps the six-hour default.
 */
export function automationInputWaitLimitSeconds(env: Record<string, string | undefined> = process.env): number {
  const raw = env.PUFFLE_AGENT_INPUT_WAIT_SECONDS?.trim();
  if (!raw || !/^\d+$/u.test(raw)) return AUTOMATION_INPUT_WAIT_LIMIT_SECONDS;
  const seconds = Number(raw);
  return seconds >= MIN_INPUT_WAIT_SECONDS && seconds <= MAX_INPUT_WAIT_SECONDS ? seconds : AUTOMATION_INPUT_WAIT_LIMIT_SECONDS;
}
/** A timely saved answer gets a separate bounded window for handoff to Eve. */
const INPUT_WAIT_HANDOFF_LIMIT_SECONDS = 6 * 60 * 60;
/** A connector approval card lives 15 minutes. The run gets a few more before it fails. */
export const AUTOMATION_ACCESS_WAIT_LIMIT_SECONDS = 20 * 60;
/** An answer Puffle has recorded but Eve has not yet taken is offered again this often. */
const INPUT_WAIT_REDISPATCH_SECONDS = 60;

export function automationInputWaitId(requestIds: readonly string[]): string {
  const ids = [...new Set(requestIds.map(id => required(id, "request id")))].sort();
  if (ids.length === 0) throw new Error("request id is required");
  return `${AUTOMATION_INPUT_WAIT_PREFIX}${ids.join(",")}`;
}

export function automationInputWaitRequestIds(waitId: string): string[] {
  return waitId.startsWith(AUTOMATION_INPUT_WAIT_PREFIX) ? waitId.slice(AUTOMATION_INPUT_WAIT_PREFIX.length).split(",").filter(Boolean) : [];
}

export async function listAutomationDefinitionInputWaits(orgId: string, sessionId: string): Promise<{ runId: string; requestIds: string[] }[]> {
  const rows = await query<{ run_id: string; access_wait_execution_id: string }>(
    `SELECT run_id,access_wait_execution_id FROM automation_definition_runs
      WHERE org_id=$1 AND status='running' AND session_id=$2 AND access_wait_execution_id LIKE $3`,
    [required(orgId, "org id"), required(sessionId, "session id"), `${AUTOMATION_INPUT_WAIT_PREFIX}%`]
  );
  return rows.map(row => ({ runId: row.run_id, requestIds: automationInputWaitRequestIds(row.access_wait_execution_id) }));
}

const CLEAR_INPUT_WAIT_STATE = `access_wait_execution_id=NULL,input_wait_kind=NULL,input_wait_prompt=NULL,input_wait_expires_at=NULL,
  input_wait_response=NULL,input_wait_decided_by=NULL,input_wait_token_digest=NULL,input_wait_attempt=0,
  input_wait_next_dispatch_at=NULL,input_wait_accepted_at=NULL`;
const CLEAR_INPUT_WAIT = `${CLEAR_INPUT_WAIT_STATE},input_wait_cancellation=NULL`;

export async function parkAutomationDefinitionInputWait(input: {
  orgId: string; runId: string; leaseToken: string; sessionId: string; turnId?: string;
  requests: readonly { requestId: string; kind: string; prompt?: string }[];
}): Promise<boolean> {
  const waitId = automationInputWaitId(input.requests.map(request => request.requestId));
  const kinds = [...new Set(input.requests.map(request => request.kind.trim() || "input"))].join(", ").slice(0, 80);
  return transaction(async client => {
    await lockDefinitionForRun(client, required(input.orgId, "org id"), required(input.runId, "run id"));
    const held = (await client.query<{ access_wait_execution_id: string | null; input_wait_cancellation: { turnId?: string } | null; input_wait_response: unknown }>(
      `SELECT access_wait_execution_id,input_wait_cancellation,input_wait_response FROM automation_definition_runs
       WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 AND session_id=$4 FOR UPDATE`,
      [input.orgId, input.runId, required(input.leaseToken, "lease token"), required(input.sessionId, "session id")])).rows[0];
    if (!held) return false;
    const prior = held.access_wait_execution_id;
    const sameTurn = input.turnId !== undefined && held.input_wait_cancellation?.turnId === input.turnId;
    // Eve emits one event per question. Only the same verified turn may add
    // cards to an unanswered batch; connector waits and handed-off answers stay fixed.
    if (prior !== null && prior !== waitId && (!prior.startsWith(AUTOMATION_INPUT_WAIT_PREFIX)
      || !sameTurn || held.input_wait_response !== null)) return false;
    const combined = prior === null ? waitId : automationInputWaitId([...automationInputWaitRequestIds(prior), ...input.requests.map(request => request.requestId)]);
    await client.query(
      `UPDATE automation_definition_runs SET access_wait_execution_id=$5,input_wait_kind=$6,input_wait_prompt=$7,
          input_wait_cancellation=CASE WHEN $9::text IS NULL THEN input_wait_cancellation ELSE jsonb_build_object('turnId',$9::text) END,
          input_wait_expires_at=CASE WHEN access_wait_execution_id IS NOT NULL THEN input_wait_expires_at ELSE now()+make_interval(secs=>$8::int) END,
          lease_until=now()+interval '10 minutes'
        WHERE org_id=$1 AND run_id=$2 AND status='running' AND lease_token=$3 AND session_id=$4`,
      [input.orgId, input.runId, input.leaseToken, input.sessionId, combined, kinds, input.requests[0]?.prompt?.slice(0, 300) ?? null,
        automationInputWaitLimitSeconds(), input.turnId ?? null]
    );
    return true;
  });
}

/** Expiry retains the exact waiting turn until Eve acknowledges cancellation.
 * A retry must never cancel a later owner reply in the same session. */
const TERMINAL_EXPIRED_WAIT = `((status IN ('completed','failed') AND
  (error_code IN ('input_wait_expired','input_wait_handoff_expired','access_wait_expired')
    OR result_repair_state#>>'{reportSend,waitExpired}'='true'
    OR result_repair_state#>>'{reportSend,waitDeclined}'='true'))
  OR (status='queued' AND result_repair_reason='delivery_incomplete' AND
    (result_repair_state#>>'{reportSend,waitExpired}'='true' OR result_repair_state#>>'{reportSend,waitDeclined}'='true')))`;
/**
 * Whether the per-minute automation sweep can find anything for this
 * workspace. Without a definition, an open run, an open delivery or an
 * expired input wait still to cancel, every phase of the sweep is a no-op,
 * and a workspace that never made an agent paid about 30 round trips a
 * minute to learn that.
 */
export async function automationSweepHasWork(orgId: string): Promise<boolean> {
  const rows = await query<{ work: boolean }>(`SELECT
      EXISTS (SELECT 1 FROM automation_definitions WHERE org_id=$1)
      OR EXISTS (SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND status IN ('queued','running'))
      OR EXISTS (SELECT 1 FROM automation_definition_deliveries WHERE org_id=$1 AND status IN ('pending','claimed'))
      OR EXISTS (SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND ${TERMINAL_EXPIRED_WAIT}
        AND input_wait_cancellation IS NOT NULL) AS work`,
  [required(orgId, "org id")]);
  return rows[0]?.work === true;
}

export async function listExpiredAutomationInputWaitTurns(orgId: string, wait?: { runId: string; sessionId: string }): Promise<{ runId: string; sessionId: string; target: { turnId?: string; requestIds?: string[] } }[]> {
  return query(`SELECT run_id AS "runId",session_id AS "sessionId",input_wait_cancellation AS target
    FROM automation_definition_runs WHERE org_id=$1 AND ${TERMINAL_EXPIRED_WAIT}
      AND session_id IS NOT NULL AND input_wait_cancellation IS NOT NULL
      AND ($2::text IS NULL OR (run_id=$2 AND session_id=$3))
      ORDER BY COALESCE(input_wait_next_dispatch_at,finished_at),run_id LIMIT 10`,
    [required(orgId, "org id"), wait?.runId ?? null, wait?.sessionId ?? null]);
}

/** Coalesce concurrent completion wakes across runtime workers. Cron remains the backstop. */
export async function claimAutomationDefinitionRecoveryTick(orgId: string): Promise<boolean> {
  return (await query(`INSERT INTO automation_definition_recovery_ticks(org_id,next_tick_at)
    VALUES ($1,clock_timestamp()+interval '5 seconds') ON CONFLICT(org_id) DO UPDATE
    SET next_tick_at=clock_timestamp()+interval '5 seconds'
    WHERE automation_definition_recovery_ticks.next_tick_at<=clock_timestamp() RETURNING org_id`, [required(orgId, "org id")])).length === 1;
}

/** A timed claim keeps concurrent wakes and refused cancellations from spinning. */
export async function claimExpiredAutomationInputWaitTurns(orgId: string): Promise<{ runId: string; sessionId: string; target: { turnId?: string; requestIds?: string[] } }[]> {
  return query(`WITH due AS (SELECT run_id FROM automation_definition_runs
    WHERE org_id=$1 AND ${TERMINAL_EXPIRED_WAIT}
      AND session_id IS NOT NULL AND input_wait_cancellation IS NOT NULL
      AND (input_wait_next_dispatch_at IS NULL OR input_wait_next_dispatch_at<=clock_timestamp())
    ORDER BY COALESCE(input_wait_next_dispatch_at,finished_at),run_id LIMIT 10 FOR UPDATE SKIP LOCKED)
    UPDATE automation_definition_runs run SET input_wait_next_dispatch_at=clock_timestamp()+interval '1 minute'
    FROM due WHERE run.org_id=$1 AND run.run_id=due.run_id
    RETURNING run.run_id AS "runId",run.session_id AS "sessionId",run.input_wait_cancellation AS target`, [required(orgId, "org id")]);
}

export async function settleExpiredAutomationInputWaitTurn(input: { orgId: string; runId: string; sessionId: string; target: { turnId?: string; requestIds?: string[] }; retry?: boolean }): Promise<void> {
  await query(`UPDATE automation_definition_runs SET
      input_wait_cancellation=CASE WHEN $5::boolean THEN input_wait_cancellation ELSE NULL END,
      input_wait_next_dispatch_at=CASE WHEN $5::boolean THEN clock_timestamp()+interval '1 minute' ELSE NULL END
    WHERE org_id=$1 AND run_id=$2 AND session_id=$3 AND input_wait_cancellation=$4::jsonb
      AND ${TERMINAL_EXPIRED_WAIT}`, [input.orgId, input.runId, input.sessionId, JSON.stringify(input.target), input.retry === true]);
}

async function lockInputWaitDefinitions(client: PoolClient, input: { orgId: string; sessionId: string; waitId?: string | undefined }): Promise<void> {
  await lockDefinitions(client, required(input.orgId, "org id"), (await client.query<{ agent_id: string }>(
    `SELECT agent_id FROM automation_definition_runs WHERE org_id=$1 AND status='running' AND session_id=$2
      AND (CASE WHEN $3::text IS NULL THEN access_wait_execution_id LIKE $4 ELSE access_wait_execution_id=$3 END)`,
    [input.orgId, required(input.sessionId, "session id"), input.waitId ?? null, `${AUTOMATION_INPUT_WAIT_PREFIX}%`])).rows.map(row => row.agent_id));
}

/** Ends the wait because the card was answered through the run. */
export async function resumeAutomationDefinitionInputWait(input: {
  orgId: string; runId?: string; leaseToken?: string; sessionId: string; requestIds: readonly string[];
}): Promise<boolean> {
  const waitId = automationInputWaitId(input.requestIds);
  return transaction(async client => {
    await lockInputWaitDefinitions(client, input);
    const held = (await client.query<{ agent_id: string; run_id: string; access_wait_execution_id: string; input_wait_response: InputWaitResponse[] | null; input_wait_token_digest: string | null }>(
      `SELECT agent_id,run_id,access_wait_execution_id,input_wait_response,input_wait_token_digest FROM automation_definition_runs
        WHERE org_id=$1 AND status='running' AND session_id=$4 AND access_wait_execution_id LIKE $5
          AND ($2::text IS NULL OR run_id=$2) AND ($3::text IS NULL OR lease_token=$3) FOR UPDATE`,
      [required(input.orgId, "org id"), input.runId ?? null, input.leaseToken ?? null, required(input.sessionId, "session id"), `${AUTOMATION_INPUT_WAIT_PREFIX}%`])).rows[0];
    if (!held) return false;
    const pending = automationInputWaitRequestIds(held.access_wait_execution_id);
    if (!input.requestIds.every(id => pending.includes(id))) return false;
    const remaining = pending.filter(id => !input.requestIds.includes(id));
    if (remaining.length > 0) {
      // A per-question resolution may drain a batch only after the runtime
      // handed its recorded answer to Eve. An arbitrary subset cannot clear it.
      if (!held.input_wait_token_digest || !input.requestIds.every(id => held.input_wait_response?.some(response => response.requestId === id))) return false;
      await client.query(`UPDATE automation_definition_runs SET access_wait_execution_id=$3,input_wait_response=$4::jsonb,
          input_wait_prompt=NULL,lease_until=now()+interval '10 minutes' WHERE org_id=$1 AND run_id=$2`,
        [input.orgId, held.run_id, automationInputWaitId(remaining), JSON.stringify(held.input_wait_response!.filter(response => remaining.includes(response.requestId)))]);
      return true;
    }
    if (held.access_wait_execution_id !== waitId) return false;
    await client.query(`UPDATE automation_definition_runs SET ${CLEAR_INPUT_WAIT},lease_until=now()+interval '10 minutes'
      WHERE org_id=$1 AND run_id=$2`, [input.orgId, held.run_id]);
    await stampAutomationRunResolution(client, input.orgId, held.agent_id, held.run_id);
    return true;
  });
}

/**
 * Ends a parked run the person declined, cancelled, or answered outside the
 * run. Without request ids it ends whichever input wait the session holds, for
 * a cancelled turn.
 */
export async function closeAutomationDefinitionInputWait(input: {
  orgId: string; runId?: string; leaseToken?: string; sessionId: string; requestIds?: readonly string[]; message?: string;
}): Promise<boolean> {
  const waitId = input.requestIds === undefined ? undefined : automationInputWaitId(input.requestIds);
  // Eve may resolve a decline before the other cards. A strict subset may
  // close the batch only when its exact pending ids have runtime handoff proof.
  const message = input.message ?? "The request for input was declined or cancelled.";
  return transaction(async client => {
    await lockInputWaitDefinitions(client, { orgId: input.orgId, sessionId: input.sessionId });
    const rows = await client.query<{ agent_id: string; run_id: string }>(
      `UPDATE automation_definition_runs SET ${CLEAR_INPUT_WAIT},status='failed',finished_at=now(),lease_token=NULL,lease_until=NULL,
          error_code='automation_cancelled',error_message=$7
        WHERE org_id=$1 AND status='running' AND session_id=$4
          AND (CASE WHEN $5::text IS NULL THEN access_wait_execution_id LIKE $6 ELSE access_wait_execution_id=$5 OR (
            access_wait_execution_id LIKE $6 AND input_wait_token_digest IS NOT NULL
            AND input_wait_response @> $8::jsonb
            AND $9::text[] <@ string_to_array(substring(access_wait_execution_id from $10::int),',')) END)
          AND ($2::text IS NULL OR run_id=$2) AND ($3::text IS NULL OR lease_token=$3)
        RETURNING agent_id,run_id`,
      [required(input.orgId, "org id"), input.runId ?? null, input.leaseToken ?? null, required(input.sessionId, "session id"),
        waitId ?? null, `${AUTOMATION_INPUT_WAIT_PREFIX}%`, message,
        JSON.stringify(input.requestIds?.map(requestId => ({ requestId })) ?? null), input.requestIds ?? [], AUTOMATION_INPUT_WAIT_PREFIX.length + 1]
    );
    for (const row of rows.rows) {
      await recordAutomationDefinitionRunOutcome(client, { orgId: input.orgId, automationId: row.agent_id,
        runId: row.run_id, status: "failed", errorCode: "automation_cancelled" });
    }
    return rows.rows.length > 0;
  });
}

export type InputWaitResponse = { requestId: string; optionId?: string; text?: string };

/**
 * Records what a verified member answered, so Puffle can give that exact
 * answer to Eve as the agent. The answer must name every card the run waits on.
 */
export async function recordAutomationDefinitionInputWaitDecision(input: {
  orgId: string; sessionId: string; responses: readonly InputWaitResponse[]; decidedBy: string;
}): Promise<"recorded" | "duplicate" | "none" | "invalid"> {
  const waitId = automationInputWaitId(input.responses.map(response => response.requestId));
  return transaction(async client => {
    await lockInputWaitDefinitions(client, { ...input, waitId });
    const rows = await client.query(
      `UPDATE automation_definition_runs SET input_wait_response=$4::jsonb,input_wait_decided_by=$5,
          input_wait_expires_at=clock_timestamp()+make_interval(secs=>$6::int),
          input_wait_next_dispatch_at=now(),input_wait_accepted_at=NULL,input_wait_attempt=0
        WHERE org_id=$1 AND status='running' AND session_id=$2 AND access_wait_execution_id=$3
          AND input_wait_response IS NULL AND input_wait_expires_at>clock_timestamp() RETURNING run_id`,
      [required(input.orgId, "org id"), required(input.sessionId, "session id"), waitId, JSON.stringify(input.responses), required(input.decidedBy, "decider"), INPUT_WAIT_HANDOFF_LIMIT_SECONDS]
    );
    if (rows.rows.length === 1) return "recorded";
    const held = await client.query(
      `SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND status='running' AND session_id=$2 AND access_wait_execution_id=$3
        AND input_wait_response=$4::jsonb AND input_wait_expires_at>clock_timestamp()`,
      [input.orgId, input.sessionId, waitId, JSON.stringify(input.responses)]
    );
    if (held.rows.length === 1) return "duplicate";
    const active = await client.query(`SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND status='running'
      AND session_id=$2 AND access_wait_execution_id LIKE $3`, [input.orgId, input.sessionId, `${AUTOMATION_INPUT_WAIT_PREFIX}%`]);
    return active.rows.length > 0 ? "invalid" : "none";
  });
}

export interface AutomationInputWaitDispatch { runId: string; sessionId: string; waitId: string; attempt: number; token: string }

/**
 * Hands out recorded answers that Eve has not taken yet, each with a fresh
 * single-use token, and delays the next offer so one worker owns each attempt.
 */
export async function claimAutomationDefinitionInputWaitDispatches(input: {
  orgId: string; sessionId?: string; limit?: number;
}): Promise<AutomationInputWaitDispatch[]> {
  return transaction(async client => {
    const due = await client.query<{ run_id: string; session_id: string; wait_id: string; attempt: number }>(
      `SELECT run_id,session_id,access_wait_execution_id AS wait_id,input_wait_attempt AS attempt FROM automation_definition_runs
        WHERE org_id=$1 AND status='running' AND access_wait_execution_id LIKE $2 AND input_wait_response IS NOT NULL
          AND input_wait_expires_at>clock_timestamp()
          AND input_wait_accepted_at IS NULL AND input_wait_next_dispatch_at<=now() AND ($3::text IS NULL OR session_id=$3)
          ${AUTOMATION_RUN_HEALTHY}
        ORDER BY input_wait_next_dispatch_at,run_id LIMIT $4 FOR UPDATE SKIP LOCKED`,
      [required(input.orgId, "org id"), `${AUTOMATION_INPUT_WAIT_PREFIX}%`, input.sessionId ?? null, input.limit ?? 20]
    );
    const claimed: AutomationInputWaitDispatch[] = [];
    for (const row of due.rows) {
      const token = randomBytes(32).toString("base64url");
      await client.query(
        `UPDATE automation_definition_runs SET input_wait_token_digest=$3,input_wait_attempt=input_wait_attempt+1,
            input_wait_next_dispatch_at=now()+make_interval(secs=>$4::int) WHERE org_id=$1 AND run_id=$2`,
        [input.orgId, row.run_id, createHash("sha256").update(token).digest("hex"), INPUT_WAIT_REDISPATCH_SECONDS]
      );
      claimed.push({ runId: row.run_id, sessionId: row.session_id, waitId: row.wait_id, attempt: row.attempt + 1, token });
    }
    return claimed;
  });
}

/** The recorded answer for one dispatch token, still waiting to be given to Eve. */
export async function readAutomationInputWaitDispatch(input: {
  orgId: string; sessionId: string; token: string;
}): Promise<{ run: AutomationDefinitionRun; waitId: string; attempt: number; responses: InputWaitResponse[] } | null> {
  const rows = await query<{ run_id: string; wait_id: string; attempt: number; responses: InputWaitResponse[] }>(
    `SELECT run_id,access_wait_execution_id AS wait_id,input_wait_attempt AS attempt,input_wait_response AS responses
       FROM automation_definition_runs
      WHERE org_id=$1 AND session_id=$2 AND status='running' AND access_wait_execution_id LIKE $3
        AND input_wait_response IS NOT NULL AND input_wait_accepted_at IS NULL AND input_wait_token_digest=$4`,
    [required(input.orgId, "org id"), required(input.sessionId, "session id"), `${AUTOMATION_INPUT_WAIT_PREFIX}%`,
      createHash("sha256").update(required(input.token, "token")).digest("hex")]
  );
  const row = rows[0];
  if (!row) return null;
  const run = await getAutomationDefinitionRun(input.orgId, row.run_id);
  return run ? { run, waitId: row.wait_id, attempt: row.attempt, responses: row.responses } : null;
}

/**
 * The answer Puffle recorded and handed to Eve for one input wait, if any. Since
 * eve 0.82 a question's answer continues the turn under the run's own identity,
 * so this record is what shows an answer came from Puffle and not from elsewhere.
 */
export async function readAutomationInputWaitAnswer(input: {
  orgId: string; sessionId: string; waitId: string; runId?: string;
}): Promise<{ runId: string; responses: InputWaitResponse[] } | null> {
  const rows = await query<{ run_id: string; responses: InputWaitResponse[] }>(
    `SELECT run_id,input_wait_response AS responses FROM automation_definition_runs
      WHERE org_id=$1 AND status='running' AND session_id=$2
        AND (CASE WHEN $4::text IS NULL THEN access_wait_execution_id=$3 ELSE run_id=$4 AND access_wait_execution_id LIKE 'input:%' END)
        AND input_wait_response IS NOT NULL AND input_wait_token_digest IS NOT NULL`,
    [required(input.orgId, "org id"), required(input.sessionId, "session id"), required(input.waitId, "wait id"), input.runId ?? null]
  );
  return rows[0] ? { runId: rows[0].run_id, responses: rows[0].responses } : null;
}

export async function markAutomationInputWaitAccepted(input: { orgId: string; runId: string; token: string }): Promise<boolean> {
  const rows = await query(
    `UPDATE automation_definition_runs SET input_wait_accepted_at=now()
      WHERE org_id=$1 AND run_id=$2 AND status='running' AND input_wait_token_digest=$3 AND input_wait_accepted_at IS NULL RETURNING run_id`,
    [input.orgId, input.runId, createHash("sha256").update(input.token).digest("hex")]
  );
  return rows.length === 1;
}

/**
 * Releases the current lease and queues a follow-up turn for the same
 * run. Clearing the prior session makes replacement startup independently
 * recoverable, while runtime-authored state prevents repeating known work.
 */
/** Repair turns already spent on one reason ($4). A row from before the counts existed has one shared count. */
/** A fresh conversation is not proof that this saved agent has never run.
 * Use ledger creation order: destination failures can move finished_at later. */
export async function hasEarlierFinishedAutomationDefinitionRun(orgId: string, automationId: string, runId: string): Promise<boolean> {
  const rows = await query(`SELECT 1 FROM automation_definition_runs previous
    JOIN automation_definition_runs current ON current.org_id=previous.org_id AND current.run_id=$3 AND current.agent_id=previous.agent_id
    WHERE previous.org_id=$1 AND previous.agent_id=$2 AND previous.run_id<>current.run_id
      AND previous.status IN ('completed','failed') AND previous.finished_at IS NOT NULL
      AND (previous.created_at,previous.run_id)<(current.created_at,current.run_id)
      AND previous.occurrence->>'source' IS DISTINCT FROM 'agent-mention' LIMIT 1`, [orgId, automationId, runId]);
  return rows.length > 0;
}

/**
 * Finishes the model phase before any destination can be claimed. The plan is
 * derived solely from the run's immutable definition snapshot, so later edits
 * never alter an already produced result's destinations.
 */
export async function completeAutomationDefinitionRun(input: {
  orgId: string;
  runId: string;
  leaseToken?: string;
  canonicalResult: string;
  /** Runtime-validated proof from a verification-only browser recovery. */
  browserRecoveryReadCallId?: string;
  browserRecoveryObservedAccount?: string;
  deliver?: boolean;
}): Promise<{ completed: boolean; deliveries: AutomationDefinitionDelivery[] }> {
  const orgId = required(input.orgId, "org id");
  const runId = required(input.runId, "run id");
  if (typeof input.canonicalResult !== "string") throw new Error("canonical result is invalid");
  const suppliedResult = boundedAutomationReport(input.canonicalResult);
  return transaction(async client => {
    const admissionOpen = await automationAdmissionOpen(client, orgId);
    await lockDefinitionForRun(client, orgId, runId);
    const run = (await client.query<DefinitionRunRow>(
      `SELECT * FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 FOR UPDATE`,
      [orgId, runId]
    )).rows[0];
    if (!run) return { completed: false, deliveries: [] };
    if (run.access_wait_execution_id !== null && run.access_wait_execution_id !== undefined) return { completed: false, deliveries: [] };
    if (!admissionOpen && run.status === "queued") return { completed: false, deliveries: [] };
    if (run.status === "failed") return { completed: false, deliveries: [] };
    if (input.leaseToken !== undefined &&
        (run.status !== "running" || run.lease_token !== input.leaseToken)) {
      return { completed: false, deliveries: [] };
    } else if (run.status === "completed") {
      const rows = await client.query<DefinitionDeliveryRow>(
        `SELECT * FROM automation_definition_deliveries WHERE org_id=$1 AND run_id=$2
          ORDER BY created_at,destination_snapshot->>'destinationId',delivery_id`,
        [orgId, runId]
      );
      return { completed: false, deliveries: rows.rows.map(definitionDeliveryFromRow) };
    } else if (run.status !== "queued" && run.status !== "running") {
      return { completed: false, deliveries: [] };
    }
    const completedRun = definitionRunFromRow(run);
    const savedReport = (run.result_repair_state as AutomationDefinitionResultRepairState | null)?.reportSend;
    const reportPhase = savedReport !== undefined && savedReport.reportDeliveryKey === `automation-definition:${runId}:${savedReport.destinationId}`;
    const canonicalResult = reportPhase ? boundedAutomationReport(savedReport.report) : suppliedResult;
    const snapshot = completedRun.definition;
    const browserRecovery = completedRun.occurrence.source === "browser-recovery" && completedRun.occurrence.event === "verify";
    if (browserRecovery) {
      if (!admissionOpen) return { completed: false, deliveries: [] };
      const { failedRunId: failureToken } = completedRun.occurrence.payload as { failedRunId: string };
      const current = (await client.query<DefinitionRow>(`SELECT * FROM automation_definitions WHERE org_id=$1 AND agent_id=$2`, [orgId, run.agent_id])).rows[0];
      if (!current || !current.enabled || !isDeepStrictEqual(current.owner_principal_id, snapshot.owner.principalId)
        || current.updated_at.getTime() !== snapshot.updatedAt.getTime()) {
        await client.query(`UPDATE automation_definition_runs SET status='failed',finished_at=now(),
          error_code='automation_browser_recovery_stale',error_message='This task changed while Puffle was checking it. Review the task and try again.'
          WHERE org_id=$1 AND run_id=$2`, [orgId, runId]);
        return { completed: false, deliveries: [] };
      }
      await client.query(`UPDATE automation_definition_health SET browser_session_blocker=NULL,updated_at=now()
        WHERE org_id=$1 AND agent_id=$2 AND browser_session_blocker->>'failureToken'=$3`, [orgId, run.agent_id, failureToken]);

    }
    const deliver = (reportPhase || input.deliver !== false || (completedRun.occurrence.source === "agent-mention" && completedRun.occurrence.event === "invoked"));
    const settled = await client.query<DefinitionRunRow>(
      `UPDATE automation_definition_runs
          SET status='completed',finished_at=now(),final_output=$3,error_code=NULL,error_message=NULL,
              occurrence=CASE WHEN occurrence->>'source'='browser-recovery' AND occurrence->>'event'='verify'
                THEN jsonb_set(occurrence,'{payload,continuationRunId}',to_jsonb(run_id)) ELSE occurrence END
        WHERE org_id=$1 AND run_id=$2 AND status IN ('queued','running') RETURNING *`,
      [orgId, runId, canonicalResult]
    );
    if (!settled.rows[0]) return { completed: false, deliveries: [] };
    await client.query(`UPDATE automation_definition_dependencies SET failure_code=NULL,failure_run_id=NULL,
      failure_at=NULL,failure_token=NULL,verified_at=now() WHERE org_id=$1 AND agent_id=$2 AND failure_run_id=$3`,
      [orgId, run.agent_id, runId]);
    // A run with no destination is finished here. One with destinations is only
    // proven once its last delivery lands, so the health reset waits for that.
    if (!deliver || snapshot.destinations.length === 0) {
      await recordAutomationDefinitionRunOutcome(client, {
        orgId,
        automationId: run.agent_id,
        runId,
        status: "completed"
      });
    }
    const deliveries: AutomationDefinitionDelivery[] = [];
    for (const destination of deliver ? snapshot.destinations : []) {
      deliveries.push(definitionDeliveryFromRow(await insertAutomationRunDelivery(client, run, destination)));
    }
    return { completed: true, deliveries };
  });
}

/** Claims exactly one persisted delivery plan. Terminal rows are never retried. */
export async function claimAutomationDefinitionDelivery(input: { orgId: string; deliveryId: string }): Promise<(AutomationDefinitionDelivery & { claimToken: string }) | null> {
  const orgId = required(input.orgId, "org id");
  return transaction(async client => {
    if (!await automationAdmissionOpen(client, orgId)) return null;
    const rows = await client.query<DefinitionDeliveryRow>(
      `UPDATE automation_definition_deliveries SET status='claimed',claimed_at=now(),claim_token=$3,updated_at=now(),attempt_count=attempt_count+1
        WHERE org_id=$1 AND delivery_id=$2 AND status='pending' RETURNING *`,
      [orgId, required(input.deliveryId, "delivery id"), randomUUID()]
    );
    return rows.rows[0] ? { ...definitionDeliveryFromRow(rows.rows[0]), claimToken: rows.rows[0].claim_token! } : null;
  });
}

/** Records the one terminal destination outcome and any adapter-owned receipt. */
export async function settleAutomationDefinitionDelivery(input: {
  orgId: string;
  deliveryId: string;
  claimToken?: string;
  status: "delivered" | "failed";
  receipt?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
}): Promise<boolean> {
  if (input.status !== "delivered" && input.status !== "failed") throw new Error("agent delivery status is invalid");
  let receipt: string | null = null;
  if (input.receipt !== undefined) {
    if (typeof input.receipt !== "string" || !input.receipt.trim() || input.receipt.length > 320) throw new Error("agent delivery receipt is invalid");
    receipt = input.receipt;
  }
  const errorCode = input.errorCode === undefined || input.errorCode === null ? null : required(input.errorCode, "automation delivery error code");
  const errorMessage = input.errorMessage === undefined || input.errorMessage === null ? null : required(input.errorMessage, "automation delivery error message");
  const orgId = required(input.orgId, "org id");
  const deliveryId = required(input.deliveryId, "automation delivery id");
  return transaction(async client => {
    const planned = (await client.query<{ run_id: string }>(
      `SELECT run_id FROM automation_definition_deliveries WHERE org_id=$1 AND delivery_id=$2`,
      [orgId, deliveryId]
    )).rows[0];
    if (!planned) return false;
    await lockDefinitionForRun(client, orgId, planned.run_id);
    const rows = await client.query<{ run_id: string }>(
      `UPDATE automation_definition_deliveries
          SET status=$3,settled_at=now(),receipt=$4,error_code=$5,error_message=$6,updated_at=now()
        WHERE org_id=$1 AND delivery_id=$2 AND status='claimed' AND claim_token IS NOT DISTINCT FROM $7 RETURNING run_id`,
      [orgId, deliveryId, input.status, receipt, errorCode, errorMessage, input.claimToken ?? null]
    );
    const runId = rows.rows[0]?.run_id;
    if (!runId) return false;
    const run = (await client.query<{ agent_id: string; status: string }>(
      `SELECT agent_id,status FROM automation_definition_runs WHERE org_id=$1 AND run_id=$2 FOR UPDATE`,
      [orgId, runId]
    )).rows[0];
    if (input.status === "delivered") {
      const outstanding = (await client.query<{ pending: string }>(
        `SELECT count(*)::text AS pending FROM automation_definition_deliveries
          WHERE org_id=$1 AND run_id=$2 AND status<>'delivered'`,
        [orgId, runId]
      )).rows[0];
      if (outstanding !== undefined && outstanding.pending === "0") {
        if (run !== undefined && run.status === "completed") {
          await recordAutomationDefinitionRunOutcome(client, {
            orgId,
            automationId: run.agent_id,
            runId,
            status: "completed"
          });
        }
      }
    }
    if (input.status === "failed") {
      const failed = await client.query<{ agent_id: string }>(
        `UPDATE automation_definition_runs
            SET status='failed',finished_at=now(),error_code=$3,error_message=$4
          WHERE org_id=$1 AND run_id=$2 AND status='completed' RETURNING agent_id`,
        [orgId, runId, errorCode ?? "destination_delivery_failed", errorMessage ?? "Destination delivery failed."]
      );
      const reverted = failed.rows[0];
      if (reverted !== undefined) {
        await recordAutomationDefinitionRunOutcome(client, {
          orgId,
          automationId: reverted.agent_id,
          runId,
          status: "failed",
          errorCode: errorCode ?? "destination_delivery_failed"
        });
      }
    }
    return true;
  });
}

/** Requeues an explicitly idempotent delivery after a retryable adapter result. */
export async function retryAutomationDefinitionDelivery(input: {
  orgId: string;
  deliveryId: string;
  claimToken?: string;
  errorCode: string;
  errorMessage: string;
}): Promise<boolean> {
  const rows = await query(
    `UPDATE automation_definition_deliveries
        SET status='pending',claimed_at=NULL,claim_token=NULL,settled_at=NULL,receipt=NULL,error_code=$3,error_message=$4,updated_at=now()
      WHERE org_id=$1 AND delivery_id=$2 AND status='claimed' AND claim_token IS NOT DISTINCT FROM $5 RETURNING delivery_id`,
    [
      required(input.orgId, "org id"),
      required(input.deliveryId, "automation delivery id"),
      required(input.errorCode, "automation delivery error code"),
      required(input.errorMessage, "automation delivery error message"),
      input.claimToken ?? null
    ]
  );
  return rows.length === 1;
}

/**
 * An abandoned pending or claimed plan becomes terminally visible. Only an
 * adapter that proves its delivery key is idempotent may explicitly requeue.
 */
export async function recoverAutomationDefinitionDeliveryState(orgId: string, now = new Date()): Promise<number> {
  validScheduleDate(now, "automation delivery recovery time");
  const scopedOrgId = required(orgId, "org id");
  return transaction(async client => {
    const staleBefore = new Date(now.getTime() - 30 * 60_000);
    const candidates = await client.query<{ agent_id: string }>(
      `SELECT DISTINCT r.agent_id FROM automation_definition_deliveries d
        JOIN automation_definition_runs r ON r.org_id=d.org_id AND r.run_id=d.run_id
        WHERE d.org_id=$1 AND d.status IN ('pending','claimed')
          AND COALESCE(d.claimed_at,d.updated_at)<$2 AND r.status='completed'`,
      [scopedOrgId, staleBefore]
    );
    await lockDefinitions(client, scopedOrgId, candidates.rows.map(row => row.agent_id));
    const rows = await client.query<{ run_id: string }>(
      `UPDATE automation_definition_deliveries
          SET status='failed',settled_at=$2,error_code='automation_delivery_stale',
              error_message='Sending this result was interrupted before the destination confirmed it, so it may not have arrived. Puffle does not resend it, so it can never arrive twice. Check the destination, and run the agent again if it is missing.',updated_at=$2
        WHERE org_id=$1 AND status IN ('pending','claimed')
          AND COALESCE(claimed_at,updated_at)<$3 RETURNING run_id`,
      [scopedOrgId, now, staleBefore]
    );
    const runIds = [...new Set(rows.rows.map(row => row.run_id))];
    if (runIds.length > 0) {
      const failed = await client.query<{ agent_id: string; run_id: string }>(
        `UPDATE automation_definition_runs
            SET status='failed',finished_at=$3,error_code='automation_delivery_stale',
                error_message='Sending this result was interrupted before the destination confirmed it, so it may not have arrived. Puffle does not resend it, so it can never arrive twice. Check the destination, and run the agent again if it is missing.'
          WHERE org_id=$1 AND run_id = ANY($2) AND status='completed' RETURNING agent_id,run_id`,
        [scopedOrgId, runIds, now]
      );
      for (const { agent_id: automationId, run_id: runId } of failed.rows) {
        await recordAutomationDefinitionRunOutcome(client, {
          orgId: scopedOrgId,
          automationId,
          runId,
          status: "failed",
          errorCode: "automation_delivery_stale"
        });
      }
    }
    return rows.rows.length;
  });
}

export async function settleAutomationDefinitionRun(input: {
  orgId: string; runId: string; leaseToken?: string; status: "completed" | "failed"; finalOutput?: string | null; errorCode?: string | null; errorMessage?: string | null;
  deliver?: boolean;
}): Promise<boolean> {
  const finalOutput = typeof input.finalOutput === "string" ? boundedAutomationReport(input.finalOutput) : input.finalOutput;
  const leaseClause = input.leaseToken === undefined ? "" : " AND status='running' AND lease_token=$7";
  const orgId = required(input.orgId, "org id");
  return transaction(async client => {
    await lockDefinitionForRun(client, orgId, required(input.runId, "run id"));
    const errorCode = input.errorCode ?? null;
    const errorMessage = input.errorMessage ?? null;
    const rows = await client.query<DefinitionRunRow>(
      `UPDATE automation_definition_runs
          SET status=$3,finished_at=now(),final_output=$4,error_code=$5,error_message=$6
        WHERE org_id=$1 AND run_id=$2 AND status IN ('queued','running')${leaseClause} RETURNING *`,
      input.leaseToken === undefined
        ? [orgId, required(input.runId, "run id"), input.status, finalOutput ?? null, errorCode, errorMessage]
        : [orgId, required(input.runId, "run id"), input.status, finalOutput ?? null, errorCode, errorMessage, required(input.leaseToken, "lease token")]
    );
    const settled = rows.rows[0];
    if (settled === undefined) return false;
    if (input.deliver && finalOutput?.trim()) {
      for (const destination of definitionRunFromRow(settled).definition.destinations) {
        await insertAutomationRunDelivery(client, settled, destination);
      }
    }
    await recordAutomationDefinitionRunOutcome(client, {
      orgId,
      automationId: settled.agent_id,
      runId: required(input.runId, "run id"),
      status: input.status,
      errorCode,
      errorMessage
    });
    return true;
  });
}
