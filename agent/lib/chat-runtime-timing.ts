import { captureSessionEvent, sessionEventIdentity, type SessionEventScope } from "./posthog-events.ts";
import { sessionOrganizationId } from "./turn-model-selection.ts";
import { sendRequestId } from "./turn-arrival.ts";
import { randomUUID } from "node:crypto";

export type RuntimeStage = "connection_classification" | "goal_hook" | "attachment_hydration"
  | "managed_billing_authorize" | "managed_billing_settle" | "managed_billing_refund" | "managed_billing_unpriced"
  | "accepted_response_wrapper" | "session_org_instructions" | "session_owner_registration" | "model_resolution"
  | "memory_recall" | "stopped_turn_recall" | "agent_replies_recall"
  | "capabilities_instructions" | "org_skills_instructions";

export interface RuntimeSpan {
  readonly spanId?: string;
  readonly stage: RuntimeStage;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly outcome: "completed" | "failed";
  readonly stepIndex?: number;
}

export interface RuntimeTimingScope {
  readonly orgId: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly stepIndex?: number;
  readonly eventId?: string;
  readonly requestId?: string;
  readonly actionId?: string;
  readonly session?: SessionEventScope;
}

export interface RuntimeTimingSnapshot {
  readonly spans: readonly RuntimeSpan[];
  readonly truncated: boolean;
}
export type RuntimeTimingLookup = (orgId: string, sessionId: string, turnId: string) => RuntimeTimingSnapshot | undefined;

/** Length of an interval union, clipped to the observed boundary. Never sum concurrent spans. */
export function coveredMs(intervals: ReadonlyArray<readonly [number, number]>, from: number, to: number): number {
  const sorted = intervals.map(([start, end]) => [Math.max(from, start), Math.min(to, end)] as const)
    .filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let cursor = from;
  for (const [start, end] of sorted) {
    if (end <= cursor) continue;
    covered += end - Math.max(cursor, start);
    cursor = end;
  }
  return covered;
}

const key = (scope: RuntimeTimingScope) => JSON.stringify([scope.orgId, scope.sessionId, scope.turnId]);
const RETENTION_MS = 30 * 60 * 1_000;
const MAX_TURNS = 2_048;
const MAX_SPANS = 256;

/** Bounded process-local observations, never checkpointed or a durable source of truth. */
export class ChatRuntimeTimings {
  private readonly turns = new Map<string, { spans: RuntimeSpan[]; truncated: boolean; touchedAt: number }>();

  constructor(
    private readonly emit: (scope: RuntimeTimingScope, span: RuntimeSpan) => void,
    private readonly clock: () => number = () => Date.now()
  ) {}

  start(orgId: string, sessionId: string, turnId: string): void {
    if (this.turns.size >= MAX_TURNS) this.turns.delete(this.turns.keys().next().value!);
    this.turns.set(key({ orgId, sessionId, turnId }), { spans: [], truncated: false, touchedAt: this.clock() });
  }

  async measure<T>(scope: RuntimeTimingScope | undefined, stage: RuntimeStage, work: () => Promise<T>): Promise<T> {
    if (scope === undefined) return work();
    const startedAt = this.clock();
    let outcome: RuntimeSpan["outcome"] = "failed";
    try {
      const result = await work();
      outcome = "completed";
      return result;
    } finally {
      const span: RuntimeSpan = { spanId: randomUUID(), stage, startedAt, endedAt: this.clock(), outcome,
        ...(scope.stepIndex === undefined ? {} : { stepIndex: scope.stepIndex }) };
      // Telemetry failure cannot replace the original result or error.
      try {
        this.record(scope, span);
        this.emit(scope, span);
      } catch { /* best effort */ }
    }
  }

  private record(scope: RuntimeTimingScope, span: RuntimeSpan): void {
    if (scope.sessionId === undefined || scope.turnId === undefined) return;
    const k = key(scope);
    const entry = this.turns.get(k);
    // An unseen start or a late settlement after close must not recreate a turn.
    if (entry === undefined) return;
    if (span.endedAt - entry.touchedAt > RETENTION_MS) { this.turns.delete(k); return; }
    entry.touchedAt = span.endedAt;
    if (entry.spans.length >= MAX_SPANS) entry.truncated = true;
    else entry.spans.push(span);
  }

  snapshot(orgId: string, sessionId: string, turnId: string): RuntimeTimingSnapshot | undefined {
    const k = key({ orgId, sessionId, turnId });
    const entry = this.turns.get(k);
    if (entry === undefined) return undefined;
    if (this.clock() - entry.touchedAt > RETENTION_MS) { this.turns.delete(k); return undefined; }
    return { spans: [...entry.spans], truncated: entry.truncated };
  }

  forget(orgId: string, sessionId: string, turnId?: string): void {
    if (turnId !== undefined) { this.turns.delete(key({ orgId, sessionId, turnId })); return; }
    for (const k of this.turns.keys()) {
      const [org, session] = JSON.parse(k) as string[];
      if (org === orgId && session === sessionId) this.turns.delete(k);
    }
  }
}

function emitRuntimeSpan(scope: RuntimeTimingScope, span: RuntimeSpan): void {
  const properties = {
    stage: span.stage, started_at_ms: span.startedAt, ended_at_ms: span.endedAt,
    span_id: span.spanId ?? "unknown", action_id: scope.actionId ?? "unknown",
    duration_ms: Math.max(0, span.endedAt - span.startedAt), outcome: span.outcome,
    turn_id: scope.turnId ?? "unknown", session_id: scope.sessionId ?? "unknown",
    request_id: scope.requestId ?? "unknown", step_index: scope.stepIndex ?? "unknown",
    event_id: scope.eventId ?? "unknown", timing_basis: "process_wall_clock"
  };
  console.info(JSON.stringify({ event: "chat_runtime_stage", orgId: scope.orgId, ...properties }));
  const identity = scope.session === undefined ? undefined : sessionEventIdentity(scope.session);
  if (identity !== undefined) captureSessionEvent(identity, "chat_runtime_stage", properties);
}

export const chatRuntimeTimings = new ChatRuntimeTimings(emitRuntimeSpan);
export const timeRuntimeStage = <T>(scope: RuntimeTimingScope | undefined, stage: RuntimeStage, work: () => Promise<T>): Promise<T> =>
  chatRuntimeTimings.measure(scope, stage, work);

/** Takes identity only from verified Eve context and its runtime event, never model parameters. */
export function runtimeTimingScope(ctx: { session: SessionEventScope & { turn?: { id?: string } | null } }, event?: unknown): RuntimeTimingScope | undefined {
  const orgId = sessionOrganizationId(ctx.session);
  if (orgId === undefined) return undefined;
  const data = (event as { data?: { turnId?: string; stepIndex?: number }; meta?: { id?: string } } | undefined)?.data;
  return {
    orgId, sessionId: ctx.session.id, session: ctx.session,
    turnId: data?.turnId ?? ctx.session.turn?.id,
    stepIndex: data?.stepIndex,
    eventId: (event as { meta?: { id?: string } } | undefined)?.meta?.id,
    requestId: sendRequestId(ctx.session.auth.current ?? ctx.session.auth.initiator)
  };
}

export function runtimeTimingProperties(snapshot: RuntimeTimingSnapshot | undefined,
  modelIntervals: ReadonlyArray<readonly [number, number]>, from: number, to: number): Record<string, string | number | boolean> {
  if (snapshot === undefined) return { authored_timing_status: "unknown" };
  const intervals = snapshot.spans.map(span => [span.startedAt, span.endedAt] as const);
  const properties: Record<string, string | number | boolean> = {
    authored_timing_status: snapshot.truncated ? "truncated" : "observed",
    authored_ms: coveredMs(intervals, from, to)
  };
  for (const stage of new Set(snapshot.spans.map(span => span.stage))) {
    properties[`${stage}_ms`] = coveredMs(snapshot.spans.filter(span => span.stage === stage)
      .map(span => [span.startedAt, span.endedAt] as const), from, to);
  }
  if (modelIntervals.length > 0) {
    const overlap = intervals.flatMap(([a, b]) => modelIntervals.map(([c, d]) => [Math.max(a, c), Math.min(b, d)] as const));
    const authored = coveredMs(overlap, from, to);
    properties.model_step_authored_ms = authored;
    properties.model_step_residual_ms = coveredMs(modelIntervals, from, to) - authored;
    properties.model_step_residual_basis = "provider_and_unobserved_framework";
  }
  return properties;
}
