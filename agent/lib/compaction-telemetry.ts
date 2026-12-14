/**
 * Eve compaction leaves no trace of its own in PostHog: its summary call is
 * an ordinary `chat <model>` generation and prompts are not stored. This folds
 * eve's compaction context facts (and archived v26 events) into
 * one `eve_compaction` event per pass, so a chat's compactions can be counted
 * and a chat that stops compacting can be found.
 */

export const COMPACTION_EVENT = "eve_compaction";

const MAX_PENDING = 2_048;

export type CompactionObservedEvent =
  | { type: "compaction.requested"; data: { modelId: string; stepIndex: number; turnId: string; usageInputTokens: number | null } }
  | { type: "compaction.completed"; data: { modelId: string; stepIndex: number; turnId: string } }
  | { type: "turn.completed" | "turn.failed" | "turn.cancelled"; data: { turnId: string } }
  | { type: "session.waiting" | "session.completed" | "session.failed" }
  | { type: string };

export type CompactionProperties = Record<string, string | number | boolean>;

interface Pending {
  readonly modelId: string;
  readonly stepIndex: number;
  readonly turnId?: string;
  readonly usageInputTokens?: number;
  readonly requestedAt: number;
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function properties(outcome: "completed" | "failed", pass: Omit<Pending, "requestedAt"> & { requestedAt?: number }, now: number, endedBy?: string): CompactionProperties {
  return {
    outcome,
    ...(pass.turnId === undefined ? {} : { turn_id: pass.turnId }),
    step_index: pass.stepIndex,
    model_id: pass.modelId,
    ...(pass.usageInputTokens === undefined ? {} : { usage_input_tokens: pass.usageInputTokens }),
    ...(pass.requestedAt === undefined ? {} : { duration_ms: Math.max(0, now - pass.requestedAt) }),
    ...(endedBy === undefined ? {} : { ended_by: endedBy })
  };
}

/**
 * One instance per process. A pass this process saw requested but never saw
 * complete before its turn ended or its session went idle is reported as failed.
 */
export class CompactionTelemetry {
  private readonly pending = new Map<string, Map<string, Pending>>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  observe(sessionId: string, event: CompactionObservedEvent): CompactionProperties[] {
    const data = "data" in event && typeof event.data === "object" && event.data !== null ? event.data as Record<string, unknown> : {};
    const turnId = typeof data.turnId === "string" ? data.turnId : undefined;
    switch (event.type) {
      case "context.started": {
        if (data.kind !== "compaction" || typeof data.changeId !== "string") return [];
        const trigger = typeof data.trigger === "object" && data.trigger !== null ? data.trigger as Record<string, unknown> : {};
        const passes = this.pending.get(sessionId) ?? new Map<string, Pending>();
        passes.set(`context:${data.changeId}`, {
          modelId: "unknown", stepIndex: -1, turnId,
          usageInputTokens: tokens(trigger.inputTokens), requestedAt: this.now()
        });
        this.pending.delete(sessionId);
        this.pending.set(sessionId, passes);
        if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
        return [];
      }
      case "model.started": {
        const scope = "scope" in event && typeof event.scope === "object" && event.scope !== null
          ? event.scope as Record<string, unknown> : {};
        if (typeof scope.changeId !== "string" || typeof data.modelId !== "string") return [];
        const key = `context:${scope.changeId}`;
        const passes = this.pending.get(sessionId);
        const pass = passes?.get(key);
        if (pass !== undefined) passes!.set(key, { ...pass, modelId: data.modelId });
        return [];
      }
      case "context.settled": {
        if (data.kind !== "compaction" || typeof data.changeId !== "string") return [];
        const key = `context:${data.changeId}`;
        const passes = this.pending.get(sessionId);
        const pass = passes?.get(key);
        passes?.delete(key);
        if (passes?.size === 0) this.pending.delete(sessionId);
        const completed = data.outcome === "completed";
        return [properties(completed ? "completed" : "failed", pass ?? { modelId: "unknown", stepIndex: -1 },
          this.now(), completed ? undefined : `context.${String(data.outcome)}`)];
      }
      case "compaction.requested": {
        if (turnId === undefined) return [];
        const pass: Pending = {
          modelId: typeof data.modelId === "string" ? data.modelId : "unknown",
          stepIndex: typeof data.stepIndex === "number" ? data.stepIndex : -1,
          turnId,
          usageInputTokens: tokens(data.usageInputTokens),
          requestedAt: this.now()
        };
        const passes = this.pending.get(sessionId) ?? new Map<string, Pending>();
        passes.set(`${turnId}:${String(pass.stepIndex)}`, pass);
        this.pending.delete(sessionId);
        this.pending.set(sessionId, passes);
        if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
        return [];
      }
      case "compaction.completed": {
        if (turnId === undefined) return [];
        const stepIndex = typeof data.stepIndex === "number" ? data.stepIndex : -1;
        const key = `${turnId}:${String(stepIndex)}`;
        const passes = this.pending.get(sessionId);
        const pass = passes?.get(key);
        passes?.delete(key);
        if (passes?.size === 0) this.pending.delete(sessionId);
        return [properties("completed", pass ?? {
          modelId: typeof data.modelId === "string" ? data.modelId : "unknown",
          stepIndex,
          turnId
        }, this.now())];
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
      case "turn.settled": {
        const passes = this.pending.get(sessionId);
        if (passes === undefined || turnId === undefined) return [];
        const failed = [...passes.entries()].filter(([, pass]) => pass.turnId === turnId);
        for (const [key] of failed) passes.delete(key);
        if (passes.size === 0) this.pending.delete(sessionId);
        return failed.map(([, pass]) => properties("failed", pass, this.now(), event.type));
      }
      // A manual pass runs between turns; when it fails eve only goes back to waiting.
      case "session.waiting":
      case "session.completed":
      case "session.failed":
      case "session.ended": {
        const passes = this.pending.get(sessionId);
        this.pending.delete(sessionId);
        return [...(passes?.values() ?? [])].map(pass => properties("failed", pass, this.now(), event.type));
      }
      default:
        return [];
    }
  }
}
