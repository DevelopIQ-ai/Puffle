import { randomBytes, randomUUID } from "node:crypto";
import {
  appendConsoleChatGoalEvaluationEvidence,
  claimConsoleChatGoalEvaluation,
  claimConsoleChatGoalDispatch,
  getCurrentConsoleChatGoal,
  markConsoleChatGoalEvaluationUncertain,
  markConsoleChatGoalDispatchAmbiguous,
  pauseConsoleChatGoal,
  pauseConsoleChatGoalForTurn,
  retireConsoleChatGoalForSessionTerminal,
  resumeConsoleChatGoalForTurn,
  settleConsoleChatGoalEvaluation,
  settleConsoleChatGoalDispatch,
  type ConsoleChatGoal,
  type ConsoleChatGoalDispatch,
  type ConsoleChatGoalEvaluation,
  type ConsoleChatGoalPauseReason,
  type ConsoleChatGoalToolEvidence,
  type ReservedConsoleChatGoalDispatch
} from "@puffle/memory";
import {
  goalDispatchConnection,
  prepareGoalDispatchTurn,
  sendPreparedGoalDispatch,
  type GoalDispatchConnection,
  type PreparedGoalDispatch
} from "./goal-dispatch.ts";
import { goalDispatchMarker } from "./goal-dispatch-marker.ts";
import { goalKickoffMessage } from "./goal-kickoff.ts";
import { evaluateGoalTurn, type GoalEvaluationResult } from "./goal-evaluator.ts";
import { goalModeEnabled } from "./goal-mode-flag.ts";
import { goalEvaluatorModel } from "./model-routing.ts";
import {
  logGoalOperationalEvent,
  logGoalOperationalFailure,
  type GoalOperationalFields
} from "./goal-observability.ts";

export type GoalLifecycleEvent =
  | { type: "message.completed"; eventId: string; turnId: string; finishReason: string; message: string | null }
  | { type: "action.result"; eventId: string; turnId: string; evidence: ConsoleChatGoalToolEvidence }
  | { type: "turn.completed"; eventId: string; turnId: string }
  | { type: "input.requested"; eventId: string; turnId: string; requestId: string | null }
  | { type: "input.resolved"; eventId: string; turnId: string; requestId: string | null }
  | { type: "authorization.required"; eventId: string; turnId: string }
  | { type: "authorization.completed"; eventId: string; turnId: string; outcome: "authorized" | "declined" | "failed" | "timed-out" }
  | { type: "turn.failed"; eventId: string; turnId: string; code: string }
  | { type: "turn.cancelled"; eventId: string; turnId: string }
  | { type: "session.failed"; eventId: string; code: string }
  | { type: "session.completed"; eventId: string };

export interface GoalEvaluatorTrace {
  event(input: Pick<GoalOperationalFields, "phase" | "verdict" | "outcome" | "durationMs">): void;
  failure(input: Pick<GoalOperationalFields, "phase" | "durationMs">, error: unknown): void;
}

export interface GoalOrchestratorDependencies {
  goalModeEnabled(): boolean;
  getGoal(orgId: string, sessionId: string): Promise<ConsoleChatGoal | null>;
  pause(input: {
    orgId: string; goalId: string; expectedStateVersion: number; reason: ConsoleChatGoalPauseReason; blockedEvidence?: string | null;
  }): Promise<ConsoleChatGoal | null>;
  pauseForTurn(input: {
    orgId: string; sessionId: string; expectedSessionGeneration: number; turnId: string;
    reason: ConsoleChatGoalPauseReason; blockedEvidence?: string | null;
  }): Promise<ConsoleChatGoal | null>;
  retireSessionTerminal?(input: { orgId: string; sessionId: string; expectedSessionGeneration: number; blockedEvidence?: string | null }): Promise<ConsoleChatGoal | null>;
  resumeForTurn(input: {
    orgId: string; sessionId: string; expectedSessionGeneration: number; turnId: string;
    reason: "input_required" | "authorization_required";
  }): Promise<ConsoleChatGoal | null>;
  appendEvaluationEvidence(input: {
    orgId: string; goalId: string; sessionId: string; sessionGeneration: number; turnId: string;
    eventId?: string; assistantMessage?: string | null; toolEvidence?: readonly ConsoleChatGoalToolEvidence[];
  }): Promise<void>;
  claimEvaluation(input: {
    orgId: string; goalId: string; sessionId: string; sessionGeneration: number; turnId: string;
  }): ReturnType<typeof claimConsoleChatGoalEvaluation>;
  evaluate(input: {
    goal: ConsoleChatGoal;
    evaluation: ConsoleChatGoalEvaluation;
    turnEvidence: readonly ConsoleChatGoalEvaluation[];
    trace: GoalEvaluatorTrace;
  }): Promise<GoalEvaluationResult>;
  settleEvaluation(input: {
    orgId: string; goalId: string; sessionId: string; sessionGeneration: number; turnId: string; claimToken: string;
    verdict: GoalEvaluationResult["verdict"]; reason: string; completionEvidence: string | null;
    dispatchId?: string; reservationToken?: string;
  }): ReturnType<typeof settleConsoleChatGoalEvaluation>;
  markEvaluationUncertain(input: {
    orgId: string; goalId: string; sessionId: string; sessionGeneration: number; turnId: string; claimToken: string; reason: string;
  }): ReturnType<typeof markConsoleChatGoalEvaluationUncertain>;
  claimDispatch(input: { orgId: string; dispatchId: string; reservationToken: string }): ReturnType<typeof claimConsoleChatGoalDispatch>;
  settleDispatch(input: {
    orgId: string; dispatchId: string; expectedStateVersion: number; expectedGoalStateVersion: number;
    claimToken: string; status: "failed"; errorCode: string;
  }): ReturnType<typeof settleConsoleChatGoalDispatch>;
  markDispatchAmbiguous(input: {
    orgId: string; dispatchId: string; expectedPreSendStateVersion: number; expectedGoalStateVersion: number;
    expectedSessionId: string; expectedSessionGeneration: number; claimToken: string; errorCode: string;
  }): ReturnType<typeof markConsoleChatGoalDispatchAmbiguous>;
  dispatchConnection(): GoalDispatchConnection | null;
  prepareDispatch(input: {
    orgId: string; dispatch: ConsoleChatGoalDispatch; reservationToken: string; claimToken: string; connection: GoalDispatchConnection; message: string;
  }): PreparedGoalDispatch;
  dispatchTurn(input: PreparedGoalDispatch): Promise<void>;
  dispatchId(): string;
  reservationToken(): string;
  diagnostic(input: GoalOperationalFields): void;
  diagnosticFailure(input: GoalOperationalFields, error: unknown): void;
}

export type GoalDispatchResult = "accepted" | "unavailable" | "ambiguous" | "stale";

const defaults: GoalOrchestratorDependencies = {
  goalModeEnabled,
  getGoal: getCurrentConsoleChatGoal,
  pause: pauseConsoleChatGoal,
  pauseForTurn: pauseConsoleChatGoalForTurn,
  retireSessionTerminal: retireConsoleChatGoalForSessionTerminal,
  resumeForTurn: resumeConsoleChatGoalForTurn,
  appendEvaluationEvidence: appendConsoleChatGoalEvaluationEvidence,
  claimEvaluation: claimConsoleChatGoalEvaluation,
  evaluate: async ({ goal, turnEvidence, trace }) => {
    const modelStartedAt = Date.now();
    trace.event({ phase: "evaluator.model_resolution.started" });
    let model;
    try {
      model = await goalEvaluatorModel({ orgId: goal.orgId, ownerClerkUserId: goal.ownerClerkUserId, ownerClerkOrganizationId: goal.ownerClerkOrganizationId });
    } catch (error) {
      trace.failure({ phase: "evaluator.model_resolution.failed", durationMs: Date.now() - modelStartedAt }, error);
      throw error;
    }
    trace.event({ phase: "evaluator.model_resolution.succeeded", durationMs: Date.now() - modelStartedAt });

    const evaluationStartedAt = Date.now();
    trace.event({ phase: "evaluator.request.started" });
    try {
      const result = await evaluateGoalTurn({
        objective: goal.objective,
        successCriteria: goal.successCriteria,
        turnEvidence: turnEvidence.map(item => ({
          turnId: item.turnId,
          assistantMessage: item.assistantMessage,
          toolEvidence: [...item.toolEvidence]
        }))
      }, { model });
      trace.event({ phase: "evaluator.response.validated", verdict: result.verdict, durationMs: Date.now() - evaluationStartedAt });
      return result;
    } catch (error) {
      trace.failure({ phase: "evaluator.request.failed", durationMs: Date.now() - evaluationStartedAt }, error);
      throw error;
    }
  },
  settleEvaluation: settleConsoleChatGoalEvaluation,
  markEvaluationUncertain: markConsoleChatGoalEvaluationUncertain,
  claimDispatch: claimConsoleChatGoalDispatch,
  settleDispatch: settleConsoleChatGoalDispatch,
  markDispatchAmbiguous: markConsoleChatGoalDispatchAmbiguous,
  dispatchConnection: goalDispatchConnection,
  prepareDispatch: prepareGoalDispatchTurn,
  dispatchTurn: sendPreparedGoalDispatch,
  dispatchId: randomUUID,
  reservationToken: () => randomBytes(32).toString("base64url"),
  diagnostic: logGoalOperationalEvent,
  diagnosticFailure: logGoalOperationalFailure
};

function goalScope(goal: ConsoleChatGoal): Pick<GoalOperationalFields,
  "orgId" | "sessionId" | "goalId" | "generation" | "goalStateVersion" | "lifecycleStatus" | "pauseReason"
> {
  return {
    orgId: goal.orgId,
    sessionId: goal.sessionId,
    goalId: goal.goalId,
    generation: goal.sessionGeneration,
    goalStateVersion: goal.stateVersion,
    lifecycleStatus: goal.lifecycleStatus,
    pauseReason: goal.pauseReason
  };
}

function dispatchScope(orgId: string, dispatch: ConsoleChatGoalDispatch): Pick<GoalOperationalFields,
  "orgId" | "sessionId" | "goalId" | "dispatchId" | "generation" | "goalStateVersion" | "dispatchStateVersion"
> {
  return {
    orgId,
    sessionId: dispatch.sessionId,
    goalId: dispatch.goalId,
    dispatchId: dispatch.dispatchId,
    generation: dispatch.sessionGeneration,
    goalStateVersion: dispatch.goalStateVersion,
    dispatchStateVersion: dispatch.stateVersion
  };
}

/** Observes already-durable Eve events and fences every mutation to the live goal binding. */
export function createGoalOrchestrator(overrides: Partial<GoalOrchestratorDependencies> = {}) {
  const dependencies = { ...defaults, ...overrides };

  async function dispatchReserved(orgId: string, reserved: ReservedConsoleChatGoalDispatch): Promise<GoalDispatchResult> {
    dependencies.diagnostic({ phase: "dispatch.claim.started", ...dispatchScope(orgId, reserved.dispatch) });
    const claimed = await dependencies.claimDispatch({
      orgId,
      dispatchId: reserved.dispatch.dispatchId,
      reservationToken: reserved.reservationToken
    });
    if (!claimed) {
      dependencies.diagnostic({ phase: "dispatch.claim.skipped", outcome: "stale", ...dispatchScope(orgId, reserved.dispatch) });
      return "stale";
    }
    dependencies.diagnostic({ phase: "dispatch.claim.succeeded", ...dispatchScope(orgId, claimed.dispatch) });
    const failPreSend = async (errorCode: string): Promise<"unavailable"> => {
      dependencies.diagnostic({ phase: "dispatch.failure_settlement.started", outcome: errorCode, ...dispatchScope(orgId, claimed.dispatch) });
      try {
        await dependencies.settleDispatch({
          orgId,
          dispatchId: claimed.dispatch.dispatchId,
          expectedStateVersion: claimed.dispatch.stateVersion,
          expectedGoalStateVersion: claimed.dispatch.goalStateVersion,
          claimToken: claimed.claimToken,
          status: "failed",
          errorCode
        });
      } catch (error) {
        dependencies.diagnosticFailure({ phase: "dispatch.failure_settlement.failed", outcome: errorCode, ...dispatchScope(orgId, claimed.dispatch) }, error);
        throw error;
      }
      dependencies.diagnostic({ phase: "dispatch.failure_settlement.succeeded", outcome: errorCode, ...dispatchScope(orgId, claimed.dispatch) });
      return "unavailable";
    };

    let prepared: PreparedGoalDispatch;
    try {
      dependencies.diagnostic({ phase: "dispatch.preparation.started", ...dispatchScope(orgId, claimed.dispatch) });
      const connection = dependencies.dispatchConnection();
      if (!connection) {
        dependencies.diagnostic({ phase: "dispatch.connection.unavailable", ...dispatchScope(orgId, claimed.dispatch) });
        return await failPreSend("dispatch_unavailable");
      }
      const goal = await dependencies.getGoal(orgId, claimed.dispatch.sessionId);
      if (!goal || goal.goalId !== claimed.dispatch.goalId) {
        dependencies.diagnostic({ phase: "dispatch.goal.missing", ...dispatchScope(orgId, claimed.dispatch) });
        return await failPreSend("dispatch_goal_missing");
      }
      prepared = dependencies.prepareDispatch({
        orgId,
        dispatch: claimed.dispatch,
        reservationToken: reserved.reservationToken,
        claimToken: claimed.claimToken,
        connection,
        message: claimed.dispatch.kind === "kickoff"
          ? goalKickoffMessage(goal.objective, goal.successCriteria)
          : goalDispatchMarker(claimed.dispatch.dispatchId)
      });
      dependencies.diagnostic({ phase: "dispatch.preparation.succeeded", ...dispatchScope(orgId, claimed.dispatch) });
    } catch (error) {
      dependencies.diagnosticFailure({ phase: "dispatch.preparation.failed", ...dispatchScope(orgId, claimed.dispatch) }, error);
      return await failPreSend("dispatch_preparation_failed");
    }

    try {
      dependencies.diagnostic({ phase: "dispatch.send.started", ...dispatchScope(orgId, claimed.dispatch) });
      await dependencies.dispatchTurn(prepared);
      dependencies.diagnostic({ phase: "dispatch.send.accepted", ...dispatchScope(orgId, claimed.dispatch) });
      return "accepted";
    } catch (error) {
      dependencies.diagnosticFailure({ phase: "dispatch.send.failed", ...dispatchScope(orgId, claimed.dispatch) }, error);
      try {
        await dependencies.markDispatchAmbiguous({
          orgId,
          dispatchId: claimed.dispatch.dispatchId,
          expectedPreSendStateVersion: claimed.dispatch.stateVersion,
          expectedGoalStateVersion: claimed.dispatch.goalStateVersion,
          expectedSessionId: claimed.dispatch.sessionId,
          expectedSessionGeneration: claimed.dispatch.sessionGeneration,
          claimToken: claimed.claimToken,
          errorCode: "dispatch_ambiguous"
        });
      } catch (markError) {
        dependencies.diagnosticFailure({ phase: "dispatch.ambiguity_mark.failed", ...dispatchScope(orgId, claimed.dispatch) }, markError);
        throw markError;
      }
      dependencies.diagnostic({ phase: "dispatch.ambiguity_mark.succeeded", ...dispatchScope(orgId, claimed.dispatch) });
      return "ambiguous";
    }
  }

  return {
    /** Dispatches a reservation made by an owner-controlled Continue transition. */
    async dispatchReserved(orgId: string, reserved: ReservedConsoleChatGoalDispatch): Promise<GoalDispatchResult> {
      return dispatchReserved(orgId, reserved);
    },

    async observe(orgId: string, sessionId: string, event: GoalLifecycleEvent): Promise<void> {
      const goal = await dependencies.getGoal(orgId, sessionId);
      if (!goal) return;
      const scope = goalScope(goal);
      dependencies.diagnostic({ phase: "lifecycle.goal_observed", eventId: event.eventId, eventType: event.type, ...scope });
      if (!dependencies.goalModeEnabled()) {
        if (goal.lifecycleStatus === "active") {
          dependencies.diagnostic({ phase: "rollout.pause.started", ...scope });
          const paused = await dependencies.pause({ orgId, goalId: goal.goalId, expectedStateVersion: goal.stateVersion, reason: "rollout_disabled" });
          dependencies.diagnostic({ phase: "rollout.pause.settled", outcome: paused === null ? "stale" : "paused", ...scope });
        }
        return;
      }

      if (event.type === "message.completed") {
        if (!event.message?.trim()) return;
        dependencies.diagnostic({
          phase: "evaluation.evidence_message.started", eventId: event.eventId, eventType: event.type,
          turnId: event.turnId, assistantMessagePresent: event.message !== null, ...scope
        });
        await dependencies.appendEvaluationEvidence({
          orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId,
          eventId: event.eventId, assistantMessage: event.message
        });
        dependencies.diagnostic({
          phase: "evaluation.evidence_message.saved", eventId: event.eventId, eventType: event.type,
          turnId: event.turnId, assistantMessagePresent: event.message !== null, ...scope
        });
        return;
      }

      if (event.type === "action.result") {
        dependencies.diagnostic({ phase: "evaluation.evidence_tool.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, toolEvidenceCount: 1, ...scope });
        await dependencies.appendEvaluationEvidence({
          orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId,
          eventId: event.eventId, toolEvidence: [event.evidence]
        });
        dependencies.diagnostic({ phase: "evaluation.evidence_tool.saved", eventId: event.eventId, eventType: event.type, turnId: event.turnId, toolEvidenceCount: 1, ...scope });
        return;
      }

      if (event.type === "turn.completed") {
        dependencies.diagnostic({ phase: "evaluation.evidence_turn.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope });
        await dependencies.appendEvaluationEvidence({
          orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId
        });
        dependencies.diagnostic({ phase: "evaluation.evidence_turn.saved", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope });
        dependencies.diagnostic({ phase: "evaluation.claim.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope });
        const claimed = await dependencies.claimEvaluation({
          orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId
        });
        if (!claimed) {
          dependencies.diagnostic({ phase: "evaluation.claim.skipped", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: "stale_or_ineligible", ...scope });
          return;
        }
        dependencies.diagnostic({
          phase: "evaluation.claim.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId,
          evaluationStatus: claimed.evaluation.status, assistantMessagePresent: claimed.evaluation.assistantMessage !== null,
          toolEvidenceCount: claimed.evaluation.toolEvidence.length, ...scope
        });
        let stage = "evaluate";
        const evaluationStartedAt = Date.now();
        try {
          dependencies.diagnostic({ phase: "evaluation.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope });
          const result = await dependencies.evaluate({
            goal,
            evaluation: claimed.evaluation,
            turnEvidence: claimed.turnEvidence,
            trace: {
              event: trace => dependencies.diagnostic({ eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope, ...trace }),
              failure: (trace, error) => dependencies.diagnosticFailure({ eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope, ...trace }, error)
            }
          });
          dependencies.diagnostic({ phase: "evaluation.completed", eventId: event.eventId, eventType: event.type, turnId: event.turnId, verdict: result.verdict, durationMs: Date.now() - evaluationStartedAt, ...scope });
          stage = "settlement";
          dependencies.diagnostic({ phase: "evaluation.settlement.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, verdict: result.verdict, ...scope });
          const settled = await dependencies.settleEvaluation({
            orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId,
            claimToken: claimed.claimToken, verdict: result.verdict, reason: result.reason, completionEvidence: result.completionEvidence,
            ...(result.verdict === "continue" ? { dispatchId: dependencies.dispatchId(), reservationToken: dependencies.reservationToken() } : {})
          });
          dependencies.diagnostic({
            phase: "evaluation.settlement.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId,
            verdict: result.verdict, continuationReserved: settled?.continuation !== undefined, outcome: settled === null ? "stale" : "settled", ...scope
          });
          if (settled?.continuation) {
            stage = "dispatch";
            const outcome = await dispatchReserved(orgId, settled.continuation);
            dependencies.diagnostic({ phase: "evaluation.continuation.finished", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome, ...scope });
          }
        } catch (error) {
          dependencies.diagnosticFailure({ phase: `evaluation.${stage}.failed`, eventId: event.eventId, eventType: event.type, turnId: event.turnId, durationMs: Date.now() - evaluationStartedAt, ...scope }, error);
          try {
            dependencies.diagnostic({ phase: "evaluation.uncertain_mark.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope });
            const paused = await dependencies.markEvaluationUncertain({
              orgId, goalId: goal.goalId, sessionId, sessionGeneration: goal.sessionGeneration, turnId: event.turnId,
              claimToken: claimed.claimToken, reason: "Puffle could not confirm the independent completion check."
            });
            dependencies.diagnostic({ phase: "evaluation.uncertain_mark.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: paused === null ? "stale" : "paused", ...scope });
          } catch (markError) {
            dependencies.diagnosticFailure({ phase: "evaluation.uncertain_mark.failed", eventId: event.eventId, eventType: event.type, turnId: event.turnId, ...scope }, markError);
            throw markError;
          }
        }
        return;
      }

      if (event.type === "input.requested" || event.type === "authorization.required") {
        const reason = event.type === "input.requested" ? "input_required" : "authorization_required";
        dependencies.diagnostic({ phase: "goal.pause_for_turn.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: reason, ...scope });
        const paused = await dependencies.pauseForTurn({
          orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration, turnId: event.turnId,
          reason,
          ...(event.type === "input.requested" && event.requestId !== null ? { blockedEvidence: event.requestId } : {})
        });
        dependencies.diagnostic({ phase: "goal.pause_for_turn.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: paused === null ? "stale" : "paused", ...scope });
        return;
      }

      if (event.type === "input.resolved") {
        dependencies.diagnostic({ phase: "goal.resume_for_turn.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: "input_required", ...scope });
        const resumed = await dependencies.resumeForTurn({ orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration, turnId: event.turnId, reason: "input_required" });
        dependencies.diagnostic({ phase: "goal.resume_for_turn.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: resumed === null ? "stale" : "resumed", ...scope });
        return;
      }

      if (event.type === "authorization.completed") {
        if (event.outcome === "authorized") {
          dependencies.diagnostic({ phase: "goal.resume_for_turn.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: "authorization_required", ...scope });
          const resumed = await dependencies.resumeForTurn({ orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration, turnId: event.turnId, reason: "authorization_required" });
          dependencies.diagnostic({ phase: "goal.resume_for_turn.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: resumed === null ? "stale" : "resumed", ...scope });
        } else {
          // A declined or failed authorization dead-ends the parked turn; the
          // parked authorization pause becomes a resumable terminal failure.
          const paused = await dependencies.pauseForTurn({
            orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration, turnId: event.turnId,
            reason: "turn_failed",
            blockedEvidence: `authorization ${event.outcome}`
          });
          dependencies.diagnostic({ phase: "goal.authorization_completed", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: paused === null ? "stale" : event.outcome, ...scope });
        }
        return;
      }

      if (event.type === "turn.failed" || event.type === "turn.cancelled") {
        const reason = event.type === "turn.failed" ? "turn_failed" : "turn_cancelled";
        dependencies.diagnostic({ phase: "goal.pause_for_turn.started", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: reason, ...scope });
        const paused = await dependencies.pauseForTurn({
          orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration, turnId: event.turnId,
          reason,
          ...(event.type === "turn.failed" ? { blockedEvidence: event.code } : {})
        });
        dependencies.diagnostic({ phase: "goal.pause_for_turn.succeeded", eventId: event.eventId, eventType: event.type, turnId: event.turnId, outcome: paused === null ? "stale" : "paused", ...scope });
        return;
      }

      dependencies.diagnostic({ phase: "goal.session_retire.started", eventId: event.eventId, eventType: event.type, ...scope });
      const retired = await dependencies.retireSessionTerminal?.({
        orgId, sessionId, expectedSessionGeneration: goal.sessionGeneration,
        ...(event.type === "session.failed" ? { blockedEvidence: event.code } : {})
      });
      dependencies.diagnostic({ phase: "goal.session_retire.succeeded", eventId: event.eventId, eventType: event.type, outcome: retired === undefined ? "not_configured" : retired === null ? "stale" : "retired", ...scope });
    }
  };
}
