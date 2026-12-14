import type { HookEvent } from "eve/hooks";
import type { SessionView } from "eve/events";
import { scorecardEvent, type ScorecardEvent, type ScorecardTerminalEvent } from "./chat-turn-scorecard-events.ts";
import type { QueryWindowSummary } from "@puffle/memory";
import type { TurnModelSelection } from "./turn-model-selection.ts";
import { isMemberStopFailureData } from "./turn-stop.ts";
import { coveredMs, runtimeTimingProperties, type RuntimeTimingLookup } from "./chat-runtime-timing.ts";

export type ChatTurnOutcome = "completed" | "failed" | "cancelled";

/**
 * The `failure_code` a member stop carries on `chat_turn`. Eve settles the
 * direct stop's aborted model call as `turn.failed` with MODEL_CALL_FAILED,
 * which would count a user-requested stop as a model failure.
 */
export const MEMBER_STOPPED_FAILURE_CODE = "member_stopped";

/**
 * One reply, measured from the person's side: how long until the first word,
 * how long in total, and where the time went. Every duration is in whole
 * milliseconds taken from the durable event clock, so a replayed stream
 * yields the same card.
 */
export interface ChatTurnScorecard {
  readonly turnId: string;
  readonly sequence: number;
  readonly outcome: ChatTurnOutcome;
  readonly totalMs: number;
  /** Absent when the turn ended before any assistant text was streamed. */
  readonly firstTextMs?: number;
  readonly firstTextTimingBasis?: "observer_progress_clock";
  readonly modelCalls: number;
  /** Eve step interval, including authored setup and framework work, not pure provider time. */
  readonly modelMs: number;
  readonly modelTimingBasis?: "eve_model_run_interval";
  /** Union of Eve step windows excluding observed action and approval waits; not provider-only time. */
  readonly stepNonActionMs: number;
  readonly runtimeTiming?: Record<string, string | number | boolean>;
  readonly requestId?: string;
  readonly toolCalls: number;
  readonly toolFailures: number;
  readonly toolMs: number;
  readonly slowestTool?: { readonly name: string; readonly ms: number };
  readonly approvals: number;
  readonly approvalWaitMs: number;
  /**
   * Wall time the person waited while no model call, tool or approval was in
   * flight: queueing, computer setup, billing checks, the runtime itself.
   * Overlapping calls are counted once.
   */
  readonly unattributedMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd?: number;
  readonly failureCode?: string;
  /** From the send arriving at the runtime to the turn starting; absent when the arrival was not seen. */
  readonly queueMs?: number;
  /** First send only: request arrival to Eve's durable session-start event. Includes auth and workflow startup. */
  readonly arrivalToSessionStartMs?: number;
  /** First send only: durable session-start to turn-start. Includes session initialization and framework work. */
  readonly sessionStartToTurnMs?: number;
  /** How long this runtime process had been up when the turn started: small means a cold start. */
  readonly runtimeAgeMs?: number;
  /** Cold starts only: process uptime when the server bundle finished loading, before any request work. */
  readonly runtimeLoadMs?: number;
  /** Cold starts only: process uptime when Puffle's first module ran, before the server bundle loads. */
  readonly runtimeBootMs?: number;
  /** From `turn.started` to the first model call: prompt assembly, memory recall, billing and tenant reads. */
  readonly setupMs?: number;
  /** Database statements issued during setup, and over the whole turn. */
  readonly setupQueries?: QueryWindowSummary;
  readonly turnQueries?: QueryWindowSummary;
  /** Input tokens the provider served from its prompt cache, summed over the turn's model calls. */
  readonly cacheReadTokens: number;
  /** Model calls that reported usage with no cached input at all. */
  readonly cacheMissSteps: number;
  /** One entry per model call, in order: `inputTokens/cacheReadTokens`, `?` when the provider reported neither. */
  readonly stepCache: readonly string[];
  /** The `step.started` model ids this turn used, deduplicated; absent when no step ran. */
  readonly models: readonly string[];
  /**
   * The billing routes the resolver took: `managed_gateway`, `linked_codex`
   * or `local_codex`; deduplicated and space-joined like `models` when a
   * turn's steps resolved differently.
   */
  readonly modelRoute?: string;
  /** The provider models the calls were built for, e.g. `gpt-6-astra` or `openai/gpt-5.4-mini`; deduplicated. */
  readonly servedModel?: string;
  /** The reasoning efforts attached to linked Codex calls; absent on the managed route. */
  readonly reasoningEffort?: string;
  /**
   * One entry per resolved step, in order: `route/model` plus `@effort` for
   * linked Codex calls, e.g. `linked_codex/gpt-6-astra@low`. This is the
   * field that preserves which model ran at which effort when a turn's
   * steps resolved differently.
   */
  readonly stepModels?: readonly string[];
}

/** Sums the database statements issued in a wall-clock window; the runtime supplies it, tests fake it. */
export type QuerySummarizer = (from: number, to: number) => QueryWindowSummary;

/** Where the card learns route and effort: the resolver's records for this org, session and turn, one per step. */
export type TurnModelSelectionLookup = (orgId: string, sessionId: string, turnId: string) => readonly TurnModelSelection[] | undefined;

/** What the runtime knows about a turn at `turn.started` that the stream does not carry. */
export interface TurnStartContext {
  readonly sequence?: number;
  /** Wall clock (ms since epoch) when the send request reached this runtime. */
  readonly arrivedAt?: number;
  readonly runtimeAgeMs?: number;
  readonly runtimeLoadMs?: number;
  readonly runtimeBootMs?: number;
  /** Verified organization the session belongs to; absent for sessions without verified org auth. */
  readonly organizationId?: string;
  readonly requestId?: string;
}

interface OpenTurn {
  readonly turnId: string;
  readonly sequence: number;
  readonly startedAt: number;
  firstTextAt?: number;
  firstTextTimingBasis?: "observer_progress_clock";
  readonly steps: Map<number | string, number>;
  readonly nativeUsage: Map<number | string, { inputTokens: number; cacheReadTokens: number; cacheIndex: number }>;
  modelCalls: number;
  modelMs: number;
  nativeModelTiming?: true;
  readonly actions: Map<string, { readonly name: string; readonly startedAt: number }>;
  toolCalls: number;
  toolFailures: number;
  toolMs: number;
  slowestTool?: { name: string; ms: number };
  readonly approvals: Map<string, number>;
  approvalCount: number;
  approvalWaitMs: number;
  readonly busy: Array<readonly [number, number]>;
  readonly modelIntervals: Array<readonly [number, number]>;
  readonly nonModelIntervals: Array<readonly [number, number]>;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  queueMs?: number;
  arrivalToSessionStartMs?: number;
  sessionStartToTurnMs?: number;
  runtimeAgeMs?: number;
  runtimeLoadMs?: number;
  runtimeBootMs?: number;
  firstStepAt?: number;
  cacheReadTokens: number;
  cacheMissSteps: number;
  readonly stepCache: string[];
  readonly models: Set<string>;
  readonly organizationId?: string;
  readonly requestId?: string;
}

const MAX_OPEN_TURNS = 2_048;

const at = (event: { meta: { at: string } }): number => {
  const time = new Date(event.meta.at).getTime();
  return Number.isNaN(time) ? Date.now() : time;
};
const elapsed = (since: number, until: number): number => Math.max(0, until - since);

function turnIdOf(event: ScorecardEvent): string | undefined {
  switch (event.type) {
    case "message.appended":
    case "step.started":
    case "step.model":
    case "step.usage":
    case "step.completed":
    case "step.failed":
    case "actions.requested":
    case "action.result":
    case "approval.candidate":
    case "approval.settled":
    case "turn.completed":
    case "turn.failed":
    case "turn.cancelled":
      return event.data.turnId;
    default:
      return undefined;
  }
}

/**
 * Folds one session's stream events into a scorecard per turn. The card is
 * returned exactly once, on the turn's terminal event, and the turn is
 * forgotten afterwards. Events for a turn whose start this process never saw
 * (a runtime that took over mid-turn) are ignored rather than measured from
 * the wrong clock.
 */
export class ChatTurnScorecards {
  private readonly open = new Map<string, OpenTurn>();
  private readonly sessionStarts = new Map<string, number>();

  constructor(
    private readonly queries?: QuerySummarizer,
    private readonly modelSelection?: TurnModelSelectionLookup,
    private readonly runtimeTimings?: RuntimeTimingLookup
  ) {}

  private key(sessionId: string, turnId: string): string { return `${sessionId}\u0000${turnId}`; }

  observe(sessionId: string, input: HookEvent | ScorecardEvent, start: TurnStartContext = {}, view?: SessionView, observedAt?: Date): ChatTurnScorecard | undefined {
    const event = scorecardEvent(input, view, start.sequence, observedAt);
    if (event === undefined) return;
    if (event.type === "session.started") {
      const startedAt = Date.parse(event.meta.at);
      if (Number.isFinite(startedAt) && !this.sessionStarts.has(sessionId)) {
        if (this.sessionStarts.size >= MAX_OPEN_TURNS) {
          const oldest = this.sessionStarts.keys().next().value;
          if (oldest !== undefined) this.sessionStarts.delete(oldest);
        }
        this.sessionStarts.set(sessionId, startedAt);
      }
      return undefined;
    }
    if (event.type === "turn.started") {
      const sessionStartedAt = this.sessionStarts.get(sessionId);
      this.sessionStarts.delete(sessionId);
      const startedAt = at(event);
      const startupTiming = event.data.sequence === 0 && start.arrivedAt !== undefined
        && sessionStartedAt !== undefined && start.arrivedAt <= sessionStartedAt && sessionStartedAt <= startedAt
        && Number.isFinite(Date.parse(event.meta.at))
        ? { arrivalToSessionStartMs: sessionStartedAt - start.arrivedAt, sessionStartToTurnMs: startedAt - sessionStartedAt }
        : {};
      if (this.open.size >= MAX_OPEN_TURNS) {
        const oldest = this.open.keys().next().value;
        if (typeof oldest === "string") this.open.delete(oldest);
      }
      this.open.set(this.key(sessionId, event.data.turnId), {
        turnId: event.data.turnId,
        sequence: event.data.sequence,
        startedAt,
        steps: new Map(),
        nativeUsage: new Map(),
        modelCalls: 0,
        modelMs: 0,
        actions: new Map(),
        toolCalls: 0,
        toolFailures: 0,
        toolMs: 0,
        approvals: new Map(),
        approvalCount: 0,
        approvalWaitMs: 0,
        busy: [],
        modelIntervals: [],
        nonModelIntervals: [],
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheMissSteps: 0,
        stepCache: [],
        models: new Set(),
        organizationId: start.organizationId,
        requestId: start.requestId,
        ...(start.arrivedAt === undefined ? {} : { queueMs: elapsed(start.arrivedAt, startedAt) }),
        ...startupTiming,
        ...(start.runtimeAgeMs === undefined ? {} : { runtimeAgeMs: Math.max(0, Math.round(start.runtimeAgeMs)) }),
        ...(start.runtimeLoadMs === undefined ? {} : { runtimeLoadMs: Math.max(0, Math.round(start.runtimeLoadMs)) }),
        ...(start.runtimeBootMs === undefined ? {} : { runtimeBootMs: Math.max(0, Math.round(start.runtimeBootMs)) })
      });
      return undefined;
    }
    const turnId = turnIdOf(event);
    if (turnId === undefined) return undefined;
    const turn = this.open.get(this.key(sessionId, turnId));
    if (turn === undefined) return undefined;
    const now = at(event);
    switch (event.type) {
      case "message.appended":
        if (turn.firstTextAt === undefined && event.data.messageDelta.length > 0) {
          turn.firstTextAt = now;
          turn.firstTextTimingBasis = event.data.timingBasis;
        }
        return undefined;
      case "step.started":
        turn.steps.set(event.data.stepIndex, now);
        turn.modelCalls += 1;
        turn.firstStepAt ??= now;
        if (typeof event.data.modelId === "string") turn.models.add(event.data.modelId);
        if (event.data.nativeUsage) {
          turn.nativeModelTiming = true;
          turn.nativeUsage.set(event.data.stepIndex, { inputTokens: 0, cacheReadTokens: 0, cacheIndex: turn.stepCache.length });
          turn.stepCache.push("?");
        }
        return undefined;
      case "step.model":
        turn.models.add(event.data.modelId);
        return;
      case "step.usage": {
        const prior = turn.nativeUsage.get(event.data.stepIndex);
        if (prior === undefined) return;
        const usage = event.data.usage;
        if (prior.inputTokens > 0 && prior.cacheReadTokens === 0) turn.cacheMissSteps -= 1;
        prior.inputTokens += usage.inputTokens ?? 0;
        prior.cacheReadTokens += usage.cacheReadTokens ?? 0;
        if (prior.inputTokens > 0 && prior.cacheReadTokens === 0) turn.cacheMissSteps += 1;
        turn.inputTokens += usage.inputTokens ?? 0;
        turn.outputTokens += usage.outputTokens ?? 0;
        turn.cacheReadTokens += usage.cacheReadTokens ?? 0;
        if (usage.costUsd !== undefined) turn.costUsd = (turn.costUsd ?? 0) + usage.costUsd;
        turn.stepCache[prior.cacheIndex] = `${prior.inputTokens}/${prior.cacheReadTokens}`;
        return;
      }
      case "step.completed":
      case "step.failed": {
        const startedAt = turn.steps.get(event.data.stepIndex);
        if (startedAt !== undefined) {
          turn.modelMs += elapsed(startedAt, now);
          turn.busy.push([startedAt, now]);
          turn.modelIntervals.push([startedAt, now]);
          turn.steps.delete(event.data.stepIndex);
        }
        if (event.type === "step.completed" && event.data.usage) {
          turn.inputTokens += event.data.usage.inputTokens ?? 0;
          turn.outputTokens += event.data.usage.outputTokens ?? 0;
          if (event.data.usage.costUsd !== undefined) turn.costUsd = (turn.costUsd ?? 0) + event.data.usage.costUsd;
          const { inputTokens, cacheReadTokens } = event.data.usage;
          turn.cacheReadTokens += cacheReadTokens ?? 0;
          if (cacheReadTokens === 0 && (inputTokens ?? 0) > 0) turn.cacheMissSteps += 1;
          turn.stepCache.push(inputTokens === undefined && cacheReadTokens === undefined ? "?" : `${inputTokens ?? "?"}/${cacheReadTokens ?? "?"}`);
        } else if (event.type === "step.completed" && !event.data.nativeUsage) {
          turn.stepCache.push("?");
        }
        return undefined;
      }
      case "actions.requested":
        for (const action of event.data.actions) {
          const name = action.kind === "tool-call" ? action.toolName ?? action.kind
            : action.kind === "subagent-call" ? `subagent:${action.subagentName}`
              : action.kind === "remote-agent-call" ? `remote:${action.remoteAgentName}`
                : action.kind;
          turn.actions.set(action.callId, { name, startedAt: now });
        }
        return undefined;
      case "action.result": {
        const action = turn.actions.get(event.data.result.callId);
        if (action === undefined) return undefined;
        turn.actions.delete(event.data.result.callId);
        const ms = elapsed(action.startedAt, now);
        turn.toolCalls += 1;
        turn.toolMs += ms;
        turn.busy.push([action.startedAt, now]);
        turn.nonModelIntervals.push([action.startedAt, now]);
        if (event.data.status !== "completed") turn.toolFailures += 1;
        if (turn.slowestTool === undefined || ms > turn.slowestTool.ms) turn.slowestTool = { name: action.name, ms };
        return undefined;
      }
      case "approval.candidate":
        if (event.data.outcome === "pending" && !turn.approvals.has(event.data.requestId)) {
          turn.approvals.set(event.data.requestId, now);
          turn.approvalCount += 1;
        }
        return undefined;
      case "approval.settled": {
        const askedAt = turn.approvals.get(event.data.requestId);
        if (askedAt !== undefined) {
          turn.approvalWaitMs += elapsed(askedAt, now);
          turn.busy.push([askedAt, now]);
          turn.nonModelIntervals.push([askedAt, now]);
          turn.approvals.delete(event.data.requestId);
        }
        return undefined;
      }
      case "turn.completed":
      case "turn.failed":
      case "turn.cancelled":
        return this.close(sessionId, turn, event, now);
      default:
        return undefined;
    }
  }

  forget(sessionId: string): void {
    this.sessionStarts.delete(sessionId);
    for (const key of this.open.keys()) if (key.startsWith(`${sessionId}\u0000`)) this.open.delete(key);
  }

  private close(
    sessionId: string,
    turn: OpenTurn,
    event: ScorecardTerminalEvent,
    now: number
  ): ChatTurnScorecard {
    this.open.delete(this.key(sessionId, turn.turnId));
    // A tool or approval still open when the turn ends counts up to the end.
    for (const action of turn.actions.values()) {
      const ms = elapsed(action.startedAt, now);
      turn.toolCalls += 1;
      turn.toolMs += ms;
      turn.busy.push([action.startedAt, now]);
      turn.nonModelIntervals.push([action.startedAt, now]);
      if (turn.slowestTool === undefined || ms > turn.slowestTool.ms) turn.slowestTool = { name: action.name, ms };
    }
    for (const askedAt of turn.approvals.values()) {
      turn.approvalWaitMs += elapsed(askedAt, now);
      turn.busy.push([askedAt, now]);
      turn.nonModelIntervals.push([askedAt, now]);
    }
    for (const startedAt of turn.steps.values()) {
      turn.modelMs += elapsed(startedAt, now);
      turn.busy.push([startedAt, now]);
      turn.modelIntervals.push([startedAt, now]);
    }
    const totalMs = elapsed(turn.startedAt, now);
    const overlap = turn.modelIntervals.flatMap(([stepStart, stepEnd]) =>
      turn.nonModelIntervals.map(([waitStart, waitEnd]) =>
        [Math.max(stepStart, waitStart), Math.min(stepEnd, waitEnd)] as const));
    const stepNonActionMs = Math.max(0,
      coveredMs(turn.modelIntervals, turn.startedAt, now) - coveredMs(overlap, turn.startedAt, now));
    const outcome: ChatTurnOutcome = event.type === "turn.completed" ? "completed"
      : event.type === "turn.failed" ? "failed" : "cancelled";
    // The resolver publishes one selection per step; by the terminal event
    // every step of this turn has already resolved.
    const selections = turn.organizationId === undefined
      ? undefined
      : this.modelSelection?.(turn.organizationId, sessionId, turn.turnId);
    const routes = [...new Set((selections ?? []).map((s) => s.route))];
    const served = [...new Set((selections ?? []).map((s) => s.model))];
    const efforts = [...new Set((selections ?? []).flatMap((s) => s.reasoningEffort === null ? [] : [s.reasoningEffort]))];
    const stepModels = (selections ?? []).map((s) =>
      s.reasoningEffort === null ? `${s.route}/${s.model}` : `${s.route}/${s.model}@${s.reasoningEffort}`);
    return {
      turnId: turn.turnId,
      sequence: turn.sequence,
      outcome,
      totalMs,
      ...(turn.firstTextAt === undefined ? {} : { firstTextMs: elapsed(turn.startedAt, turn.firstTextAt) }),
      ...(turn.firstTextTimingBasis === undefined ? {} : { firstTextTimingBasis: turn.firstTextTimingBasis }),
      modelCalls: turn.modelCalls,
      modelMs: turn.modelMs,
      ...(turn.nativeModelTiming ? { modelTimingBasis: "eve_model_run_interval" as const } : {}),
      stepNonActionMs,
      runtimeTiming: runtimeTimingProperties(turn.organizationId === undefined ? undefined
        : this.runtimeTimings?.(turn.organizationId, sessionId, turn.turnId), turn.modelIntervals, turn.startedAt, now),
      ...(turn.requestId === undefined ? {} : { requestId: turn.requestId }),
      toolCalls: turn.toolCalls,
      toolFailures: turn.toolFailures,
      toolMs: turn.toolMs,
      ...(turn.slowestTool === undefined ? {} : { slowestTool: { ...turn.slowestTool } }),
      approvals: turn.approvalCount,
      approvalWaitMs: turn.approvalWaitMs,
      unattributedMs: Math.max(0, totalMs - coveredMs(turn.busy, turn.startedAt, now)),
      inputTokens: turn.inputTokens,
      outputTokens: turn.outputTokens,
      ...(turn.costUsd === undefined ? {} : { costUsd: turn.costUsd }),
      ...(event.type === "turn.failed"
        ? { failureCode: isMemberStopFailureData(event.data) ? MEMBER_STOPPED_FAILURE_CODE : event.data.code }
        : {}),
      ...(turn.queueMs === undefined ? {} : { queueMs: turn.queueMs }),
      ...(turn.arrivalToSessionStartMs === undefined ? {} : {
        arrivalToSessionStartMs: turn.arrivalToSessionStartMs,
        sessionStartToTurnMs: turn.sessionStartToTurnMs
      }),
      ...(turn.runtimeAgeMs === undefined ? {} : { runtimeAgeMs: turn.runtimeAgeMs }),
      ...(turn.runtimeLoadMs === undefined ? {} : { runtimeLoadMs: turn.runtimeLoadMs }),
      ...(turn.runtimeBootMs === undefined ? {} : { runtimeBootMs: turn.runtimeBootMs }),
      ...(turn.firstStepAt === undefined ? {} : { setupMs: elapsed(turn.startedAt, turn.firstStepAt) }),
      ...(this.queries === undefined || turn.firstStepAt === undefined
        ? {}
        : { setupQueries: this.queries(turn.startedAt, turn.firstStepAt) }),
      ...(this.queries === undefined ? {} : { turnQueries: this.queries(turn.startedAt, now) }),
      cacheReadTokens: turn.cacheReadTokens,
      cacheMissSteps: turn.cacheMissSteps,
      stepCache: [...turn.stepCache],
      models: [...turn.models],
      ...(routes.length === 0 ? {} : { modelRoute: routes.join(" ") }),
      ...(served.length === 0 ? {} : { servedModel: served.join(" ") }),
      ...(efforts.length === 0 ? {} : { reasoningEffort: efforts.join(" ") }),
      ...(stepModels.length === 0 ? {} : { stepModels })
    };
  }
}

function queryProperties(prefix: string, summary: QueryWindowSummary): Record<string, string | number> {
  return {
    [`${prefix}_queries`]: summary.count,
    [`${prefix}_query_ms`]: summary.ms,
    [`${prefix}_query_connections_opened`]: summary.openedConnections,
    ...(summary.queuedConnections === undefined ? {} : { [`${prefix}_query_connections_queued`]: summary.queuedConnections }),
    ...(summary.wallMs === undefined ? {} : { [`${prefix}_query_wall_ms`]: summary.wallMs }),
    ...(summary.maxMs === undefined ? {} : { [`${prefix}_query_max_ms`]: summary.maxMs }),
    ...(summary.loopLagMaxMs === undefined ? {} : { [`${prefix}_event_loop_lag_max_ms`]: summary.loopLagMaxMs }),
    [`${prefix}_slowest_queries`]: summary.slowest.map((entry) => `${entry.label} x${entry.count} ${entry.ms}ms`).join(", "),
    ...(summary.frequent === undefined ? {} : {
      [`${prefix}_frequent_queries`]: summary.frequent.map((entry) => `${entry.label} x${entry.count}`).join(", ")
    })
  };
}

/** The flat PostHog property set for one `chat_turn` event. */
export function chatTurnProperties(card: ChatTurnScorecard): Record<string, string | number | boolean> {
  return {
    turn_id: card.turnId,
    turn_sequence: card.sequence,
    outcome: card.outcome,
    total_ms: card.totalMs,
    ...(card.firstTextMs === undefined ? { streamed_text: false } : { streamed_text: true, first_text_ms: card.firstTextMs }),
    ...(card.firstTextTimingBasis === undefined ? {} : { first_text_timing_basis: card.firstTextTimingBasis }),
    model_calls: card.modelCalls,
    model_ms: card.modelMs,
    step_non_action_ms: card.stepNonActionMs,
    model_timing_basis: card.modelTimingBasis ?? "eve_step_interval",
    query_timing_basis: "approximate_process_window",
    ...(card.runtimeTiming ?? { authored_timing_status: "unknown" }),
    ...(card.requestId === undefined ? {} : { request_id: card.requestId }),
    tool_calls: card.toolCalls,
    tool_failures: card.toolFailures,
    tool_ms: card.toolMs,
    ...(card.slowestTool === undefined ? {} : { slowest_tool: card.slowestTool.name, slowest_tool_ms: card.slowestTool.ms }),
    approvals: card.approvals,
    approval_wait_ms: card.approvalWaitMs,
    unattributed_ms: card.unattributedMs,
    input_tokens: card.inputTokens,
    output_tokens: card.outputTokens,
    ...(card.costUsd === undefined ? {} : { cost_usd: card.costUsd }),
    ...(card.failureCode === undefined ? {} : { failure_code: card.failureCode }),
    ...(card.queueMs === undefined ? {} : { queue_ms: card.queueMs }),
    ...(card.arrivalToSessionStartMs === undefined || card.sessionStartToTurnMs === undefined ? {} : {
      arrival_to_session_start_ms: card.arrivalToSessionStartMs,
      session_start_to_turn_ms: card.sessionStartToTurnMs,
      queue_timing_basis: "send_arrival_and_durable_events"
    }),
    ...(card.runtimeAgeMs === undefined ? {} : { runtime_age_ms: card.runtimeAgeMs }),
    ...(card.runtimeLoadMs === undefined ? {} : { runtime_load_ms: card.runtimeLoadMs }),
    ...(card.runtimeBootMs === undefined ? {} : { runtime_boot_ms: card.runtimeBootMs }),
    ...(card.setupMs === undefined ? {} : { setup_ms: card.setupMs }),
    ...(card.setupQueries === undefined ? {} : queryProperties("setup", card.setupQueries)),
    ...(card.turnQueries === undefined ? {} : queryProperties("turn", card.turnQueries)),
    cache_read_tokens: card.cacheReadTokens,
    cache_miss_steps: card.cacheMissSteps,
    step_cache: card.stepCache.join(" "),
    ...(card.models.length === 0 ? {} : { model: card.models.join(" ") }),
    ...(card.modelRoute === undefined ? {} : { model_route: card.modelRoute }),
    ...(card.servedModel === undefined ? {} : { served_model: card.servedModel }),
    ...(card.reasoningEffort === undefined ? {} : { reasoning_effort: card.reasoningEffort }),
    ...(card.stepModels === undefined ? {} : { step_models: card.stepModels.join(" ") })
  };
}
