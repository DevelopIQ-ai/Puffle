"use client";

import { useState } from "react";
import { TargetIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { formControlClass } from "@/components/ui/form-control";
import { StatusDot } from "@/components/ui/status-dot";
import { DialogFooter } from "@/components/ui/dialog";
import { Modal } from "@/components/ui/modal";
import { Hint } from "@/components/ui/hint";
import type { ChatGoal } from "@/lib/console-api";
import { goalErrorCopy, goalEvidenceCopy, goalStateCopy } from "@/lib/goal-mode-ui";
import { cn } from "@/lib/utils";
import { CHAT_CARD_SURFACE, CHAT_DIALOG_FIELD_LABEL, ChatCardAlert, ChatCardDescription, ChatCardFooter, ChatCardHeader } from "./chat-card";

export function GoalModeCard({
  goal,
  onAction,
  onStopCurrentStep,
  onViewRequest
}: {
  goal: ChatGoal;
  onAction: (action: "pause" | "continue" | "stop") => Promise<void>;
  onStopCurrentStep?: () => void;
  onViewRequest?: () => void;
}) {
  const [busy, setBusy] = useState<"pause" | "continue" | "stop" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const state = goalStateCopy(goal.lifecycleStatus, goal.pauseReason);
  const evidence = goal.blockedEvidence;
  const detail = goal.lifecycleStatus === "completed"
    ? goal.completionEvidence
    : goal.lifecycleStatus === "paused" && evidence !== null
      ? evidence.includes("\"verified_member_message\"")
        ? "A teammate sent a message in this chat."
        : goalEvidenceCopy(evidence)
      : null;
  const latestCheck = goal.lastEvaluationReason !== null && goal.lastEvaluationReason !== undefined && goal.lastEvaluationReason !== detail
    ? goal.lastEvaluationReason
    : null;
  const act = async (action: "pause" | "continue" | "stop") => {
    setBusy(action);
    setError(null);
    try {
      await onAction(action);
    } catch (cause) {
      setError(goalErrorCopy(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Goal Mode" className={cn(CHAT_CARD_SURFACE, "mb-2 grid w-full gap-3 p-4 text-body")}>
      <ChatCardHeader icon={<TargetIcon />} title="Goal mode" action={
        <span aria-live="polite" className="flex items-center gap-1.5 text-caption text-puffle-muted" role="status">
          <StatusDot tone={goal.lifecycleStatus === "active" ? "accent" : "muted"} />{state}
        </span>
      }>
        <Hint label={goal.objective}>
          <ChatCardDescription className="truncate">{goal.objective}</ChatCardDescription>
        </Hint>
        {detail !== null && <p className="mt-1 whitespace-pre-wrap break-words text-caption text-puffle-muted">{detail}</p>}
      </ChatCardHeader>
      {expanded && (
        <dl className="grid gap-2 border-t border-border pt-3 text-caption">
          <GoalText label="Objective" value={goal.objective} />
          <GoalText label="Success criteria" value={goal.successCriteria} />
          {latestCheck !== null && <GoalText label="Latest check" value={latestCheck} />}
        </dl>
      )}
      <ChatCardFooter start={
        <ActionButton aria-expanded={expanded} className="-ml-2.5" onClick={() => setExpanded((value) => !value)} size="xs" variant="text">{expanded ? "Hide details" : "Details"}</ActionButton>
      }>
        {goal.canControl && <>
          {goal.canPause && <ActionButton disabled={busy !== null} onClick={() => void act("pause")} size="sm" variant="outline">Pause</ActionButton>}
          {onViewRequest !== undefined && <ActionButton disabled={busy !== null} onClick={onViewRequest} size="sm" variant="outline">View request</ActionButton>}
          {onStopCurrentStep !== undefined && <ActionButton disabled={busy !== null} onClick={onStopCurrentStep} size="sm" variant="outline">Stop current step</ActionButton>}
          {goal.canStop && <ActionButton disabled={busy !== null} onClick={() => void act("stop")} size="sm" variant="danger">Stop goal</ActionButton>}
          {goal.canContinue && <ActionButton disabled={busy !== null} onClick={() => void act("continue")} size="sm" variant="primary">Continue</ActionButton>}
        </>}
      </ChatCardFooter>
      {error !== null && <ChatCardAlert>{error}</ChatCardAlert>}
    </section>
  );
}

const GOAL_FIELD = cn(formControlClass, "min-h-20 py-2");

function GoalText({ label, value }: { label: string; value: string }) {
  return <div className="grid gap-0.5"><dt className="text-chip text-puffle">{label}</dt><dd className="whitespace-pre-wrap break-words text-puffle-muted">{value}</dd></div>;
}

export function GoalModeDialog({
  open,
  onOpenChange,
  onStart
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStart: (objective: string, successCriteria: string) => Promise<void>;
}) {
  const [objective, setObjective] = useState("");
  const [successCriteria, setSuccessCriteria] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (objective.trim().length === 0 || successCriteria.trim().length === 0) {
      setError("Add both an objective and success criteria.");
      return;
    }
    setStarting(true);
    setError(null);
    try {
      await onStart(objective.trim(), successCriteria.trim());
      setObjective("");
      setSuccessCriteria("");
      onOpenChange(false);
    } catch (cause) {
      setError(goalErrorCopy(cause));
    } finally {
      setStarting(false);
    }
  };
  return (
    open && <Modal
      className="gap-0"
      closeButton={!starting}
      description="Set the outcome and how you will know it is complete. Goal Mode can take up to 10 automatic follow-up steps."
      layout="stack"
      onClose={() => onOpenChange(false)}
      title="Start Goal Mode"
    >
        <form onSubmit={submit}>
          <div className="mt-4 grid gap-3">
            <label className={CHAT_DIALOG_FIELD_LABEL} htmlFor="goal-objective">Objective
              <textarea autoFocus className={GOAL_FIELD} id="goal-objective" onChange={(event) => setObjective(event.target.value)} required value={objective} />
            </label>
            <label className={CHAT_DIALOG_FIELD_LABEL} htmlFor="goal-success-criteria">Success criteria
              <textarea className={GOAL_FIELD} id="goal-success-criteria" onChange={(event) => setSuccessCriteria(event.target.value)} required value={successCriteria} />
            </label>
            {error !== null && <ChatCardAlert>{error}</ChatCardAlert>}
          </div>
          <DialogFooter className="mt-4">
            <ActionButton disabled={starting} type="submit" variant="primary">{starting ? "Starting…" : "Start"}</ActionButton>
          </DialogFooter>
        </form>
    </Modal>
  );
}
