import { ApiError, type ChatGoal, type ModelInfo } from "@/lib/console-api";

export interface GoalSlashCommand {
  readonly id: "goal" | "goal-pause" | "goal-continue" | "goal-stop";
  readonly label: string;
  readonly description: string;
  readonly disabled?: boolean;
}

/** The picker offers only models available through the member's existing routes. */
export function isGoalModelAvailable(model: ModelInfo | null): boolean {
  if (!model?.model) return false;
  const selected = model?.options.find((option) => option.id === model.model || option.fastId === model.model);
  return selected !== undefined && selected.linked !== false && model.selectionErrorCode === undefined;
}

/** Owners can start Goal Mode before Eve has created the new chat. */
export function goalSlashCommands(input: {
  modelAvailable: boolean;
  hasClaimedChat: boolean;
  goal: ChatGoal | null;
  eveBusy: boolean;
  canStart: boolean;
  goalModeEnabled: boolean;
}): readonly GoalSlashCommand[] {
  if (!input.modelAvailable || !input.goalModeEnabled) return [];
  if (!input.hasClaimedChat) {
    return [{
      id: "goal",
      label: "/goal",
      description: !input.canStart ? "Send a normal message first to start a fresh Eve session."
        : input.eveBusy ? "Wait for the current Eve turn or request before starting Goal Mode."
          : "Start Goal Mode for this new chat.",
      ...(!input.canStart || input.eveBusy ? { disabled: true } : {})
    }];
  }
  const goal = input.goal;
  if (goal === null || goal.lifecycleStatus === "completed" || goal.lifecycleStatus === "stopped") {
    return [{
      id: "goal",
      label: "/goal",
      description: !input.canStart ? "Send a normal message first to start a fresh Eve session." : input.eveBusy ? "Wait for the current Eve turn or request before starting Goal Mode." : "Start Goal Mode for this chat.",
      disabled: !input.canStart || input.eveBusy
    }];
  }
  const commands: GoalSlashCommand[] = [];
  if (goal.canPause) commands.push({ id: "goal-pause", label: "/goal pause", description: "Pause the active goal." });
  const continuationBlocked = goal.pauseReason === "input_required" || goal.pauseReason === "approval_required" || goal.pauseReason === "authorization_required" || goal.pauseReason === "rollout_disabled" || goal.pauseReason === "session_terminal";
  if (goal.canContinue && !continuationBlocked) commands.push({ id: "goal-continue", label: "/goal continue", description: "Resume the paused goal." });
  if (goal.canStop) commands.push({ id: "goal-stop", label: "/goal stop", description: "Stop the active goal." });
  return commands;
}

/** Retries a just-created Goal only while its local bootstrap receipt is still fresh. */
export function goalBootstrapPollDelay(bootstrapUntil: number | undefined, now = Date.now()): number | null {
  if (bootstrapUntil === undefined || !Number.isSafeInteger(bootstrapUntil) || bootstrapUntil <= now) return null;
  return Math.min(500, bootstrapUntil - now);
}

/** Converts stable Goal Mode API codes into copy a member can act on. */
export function goalErrorCopy(cause: unknown): string {
  const code = cause instanceof ApiError && typeof cause.details?.error === "string" ? cause.details.error : null;
  switch (code) {
    case "rollout_disabled": return "Goal Mode is not enabled for this workspace.";
    case "authorization_required": return "Check your workspace and model access before continuing.";
    case "model_changed": return "Choose an available model or reconnect your selected model before continuing.";
    case "codex_unavailable": return "Personal Codex is currently unavailable. Try again shortly.";
    case "goal_state_conflict": return "Goal Mode changed in another tab. The latest state has been loaded.";
    case "goal_dispatch_ambiguous": return "Goal Mode could not confirm the automatic step. Refresh the chat before trying again.";
    case "goal_dispatch_unavailable": return "Goal Mode cannot start an automatic step right now. Try again shortly.";
    case "goal_draft_conflict": return "This new chat is already starting Goal Mode. Wait a moment, then reopen it.";
    case "owner_required": return "Only the chat owner can control Goal Mode.";
    case "not_found": return "Goal Mode is unavailable for this chat.";
    case "chat_session_retired": return "Send a normal message first to start a fresh Eve session.";
    default: return cause instanceof Error ? cause.message : "Goal Mode could not be updated.";
  }
}

/** Turns an internal goal error code into copy; evaluator prose passes through. */
export function goalEvidenceCopy(evidence: string): string {
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(evidence)) return evidence;
  switch (evidence) {
    case "dispatch_ambiguous":
    case "response_lost": return "The last step may not have reached the chat";
    case "send_lease_expired": return "The last step timed out while sending";
    default: return evidence.replace(/[_.-]+/g, " ");
  }
}

export function goalStateCopy(status: "active" | "paused" | "completed" | "stopped", pauseReason: string | null): string {
  if (status === "active") return "Active";
  if (status === "completed") return "Complete";
  if (status === "stopped") return "Stopped";
  switch (pauseReason) {
    case "limit_reached": return "10 automatic turns used";
    case "owner_paused": return "Paused by you";
    case "model_changed": return "Paused because the model changed or is unavailable";
    case "authorization_required": return "Paused because access needs attention";
    case "codex_unavailable": return "Paused because Codex needs attention";
    case "billing_paused": return "Paused because billing needs attention";
    case "rollout_disabled": return "Paused because Goal Mode is disabled";
    case "input_required":
    case "approval_required":
    case "owner_input_required": return "Waiting for you";
    case "turn_failed": return "Paused because the last step failed";
    case "turn_cancelled": return "Paused because the last step was stopped";
    case "evaluation_uncertain": return "Paused because the completion check could not be confirmed";
    case "dispatch_ambiguous": return "This goal cannot be continued; stop it and start a new goal";
    case "session_terminal": return "Send a normal message first to rebind this chat to a fresh Eve session, then continue Goal Mode";
    case "goal_blocked": return "Paused because the goal is blocked";
    default: return "Paused";
  }
}
