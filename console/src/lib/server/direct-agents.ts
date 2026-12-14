import type { AutomationDefinition, AutomationDefinitionRun } from "@puffle/memory";
import { automationAgentAvatarPath } from "../../../../agent/lib/automation-agent-avatar";

/** The connector slug of a saved connection id (`slug.owner.name`); the rest names an account. */
const service = (connection: string | null | undefined) => connection ? connection.split(".")[0]! : null;

export function projectHeldChanges(held: { runId: string; finishedAt: Date | null; operation: string;
  label: { connection: string; tool: string } | null }[]) {
  return held.map(change => ({ runId: change.runId, finishedAt: change.finishedAt?.toISOString() ?? null, operation: change.operation,
    service: service(change.label?.connection), connection: change.label?.connection ?? null, tool: change.label?.tool ?? null }));
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

function providerRefusals(state: unknown) {
  const list = record(state)?.providerRefusals;
  return Array.isArray(list) ? list.flatMap(item => {
    const entry = record(item);
    return entry && typeof entry.connection === "string" && typeof entry.tool === "string" && typeof entry.status === "number" && typeof entry.at === "string"
      ? [{ service: service(entry.connection)!, tool: entry.tool, status: entry.status, at: entry.at }] : [];
  }) : [];
}

function releasedChanges(state: unknown) {
  const list = record(state)?.releasedConnectorWrites;
  return Array.isArray(list) ? list.flatMap(item => {
    const entry = record(item);
    const label = record(entry?.label);
    return entry && (entry.outcome === "not_sent" || entry.outcome === "done") && typeof entry.releasedAt === "string"
      ? [{ service: service(typeof label?.connection === "string" ? label.connection : null), tool: typeof label?.tool === "string" ? label.tool : null,
        outcome: entry.outcome as "not_sent" | "done", releasedAt: entry.releasedAt }] : [];
  }) : [];
}

function config(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function destinationTarget(value: unknown): string | null {
  return config(value).target ?? config(value).host ?? null;
}

function destinationName(value: unknown, key: "workspaceName" | "channelName"): string | null {
  return config(value)[key] ?? null;
}

function publicError(code: string | null, message: string | null) {
  return code || message ? { code: code?.replace(/^automation_/u, "agent_") ?? null, message } : null;
}

export function projectDirectAgent(definition: AutomationDefinition) {
  return {
    agentId: definition.automationId,
    avatarPath: automationAgentAvatarPath(definition.avatarTone, definition.avatarShape),
    creatorId: definition.owner?.principalId,
    name: definition.name,
    ...(definition.description ? { description: definition.description } : {}),
    ...(definition.legacyName ? { legacyName: definition.legacyName } : {}),
    standingInstructions: definition.standingInstructions,
    ...(definition.githubTargets === undefined ? {} : { githubTargets: definition.githubTargets }),
    ...(definition.connectionTargets === undefined ? {} : { connectionTargets: definition.connectionTargets }),
    trigger: definition.trigger,
    destinations: definition.destinations,
    model: definition.model,
    titleGuidance: definition.titleGuidance,
    memory: definition.memory,
    enabled: definition.enabled,
    ...(definition.health === undefined ? {} : { health: definition.health }),
    sharing: definition.sharing,
    createdAt: definition.createdAt.toISOString(),
    updatedAt: definition.updatedAt.toISOString()
  };
}

export function projectDirectAgentRun(run: AutomationDefinitionRun) {
  return {
    runId: run.runId,
    agentId: run.automationId,
    occurrence: run.occurrence,
    status: run.status,
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt?.toISOString() ?? null,
    finishedAt: run.finishedAt?.toISOString() ?? null,
    finalOutput: run.finalOutput,
    modelNotice: run.modelNotice ?? null,
    deliveries: run.deliveries.map(delivery => ({
      destinationId: delivery.destination.destinationId,
      type: delivery.destination.type,
      version: delivery.destination.version,
      target: destinationTarget(delivery.destination.config),
      workspaceName: destinationName(delivery.destination.config, "workspaceName"),
      channelName: destinationName(delivery.destination.config, "channelName"),
      status: delivery.status,
      receipt: delivery.receipt,
      error: publicError(delivery.errorCode, delivery.errorMessage),
      settledAt: delivery.settledAt?.toISOString() ?? null
    })),
    error: publicError(run.errorCode, run.errorMessage),
    /** A parked run waits for a person to answer; the console labels it so. */
    waiting: run.inputWait ? { kind: run.inputWait.kind, prompt: run.inputWait.prompt, expiresAt: run.inputWait.expiresAt?.toISOString() ?? null }
      : run.approvalWait ? { kind: "approval", prompt: null, expiresAt: run.approvalWait.expiresAt?.toISOString() ?? null } : null,
    /** Model work the run did; null for runs recorded before usage was kept. */
    usage: run.usage ?? null,
    /** The runtime started this occurrence again (a turn that failed before any tool call, a worker that stopped reporting). */
    retries: (run.resultRepairAttempts ?? 0) > 0 && run.resultRepairReason !== null
      ? { count: run.resultRepairAttempts, reason: run.resultRepairReason, message: run.resultRepairMessage?.slice(0, 300) ?? null } : null,
    providerRefusals: providerRefusals(run.resultRepairState),
    releasedChanges: releasedChanges(run.resultRepairState),
    sessionId: run.sessionId
  };
}
