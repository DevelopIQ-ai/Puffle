"use client";

import { useState } from "react";
import { Notice } from "@/components/ui/notice";
import { agentNoticeIsDismissed, dismissAgentNotice, type AgentNoticeKind } from "@/lib/agent-notice-dismissal";
import { releaseAgentHeldChange, type Agent, type AgentHeldChange } from "@/lib/console-api";
import { AgentBlockerNotice, AgentRecoveryNotice } from "./automations-pane";
import { composerColumn } from "./chat-column";
import { useTurnOnAgent } from "./use-turn-on-agent";

/**
 * What stands between an agent and its next run, above its conversation's
 * composer: what blocks it, saved work to review, or that it is turned off.
 * Each says how to fix it here, so a fix is never a page away. Missed schedules,
 * a failed last run and turned off can be closed, and stay closed for this
 * member and agent;
 * saved work to review cannot, since it will not run until someone acts.
 */
export function AgentConversationNotices({
  agent,
  dismissalScope,
  onOpenPlugin,
  onReviewRuns,
  onChanged,
}: {
  agent: Agent;
  /** Whose closed notices these are: the member in this workspace. */
  dismissalScope: string;
  onOpenPlugin?: (slug: string) => void;
  onReviewRuns: () => void;
  /** The agent as saved, once it has been turned on. */
  onChanged: (agent: Agent) => void;
}) {
  const { turnOn, turningOn, error } = useTurnOnAgent(agent, onChanged);
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const shown = (kind: AgentNoticeKind) => !closed.has(`${agent.agentId}:${kind}`)
    && !agentNoticeIsDismissed(dismissalScope, agent.agentId, kind);
  const close = (kind: AgentNoticeKind) => () => {
    dismissAgentNotice(dismissalScope, agent.agentId, kind);
    setClosed((current) => new Set(current).add(`${agent.agentId}:${kind}`));
  };
  // A browser sign-in that stops it has its own recovery card in the conversation.
  const blocked = agent.health?.blockedAt != null
    && !(agent.health.browserSession && agent.health.dependencies.length === 0);
  // Saved work waiting for review is a request to act, so only a notice of missed schedules alone can be closed.
  const reviewRuns = Boolean(agent.health?.reviewRuns);
  const recovery = reviewRuns || (shown("missed-schedules") && Boolean(agent.health?.missedScheduleCount));
  const disabled = shown("disabled") && !agent.enabled;
  // A new failure opens a new notice, so closing one never hides the next.
  const failures = agent.health?.consecutiveFailures ?? 0;
  const lastFailure = failures > 0 && agent.health?.lastRun?.status === "failed" ? agent.health.lastRun : null;
  const failedKind: AgentNoticeKind | null = lastFailure ? `last-run-failed:${lastFailure.runId}` : null;
  const failed = failedKind !== null && !blocked && shown(failedKind);
  const held = agent.heldChanges ?? [];
  if (!blocked && !recovery && !disabled && !failed && held.length === 0) return null;
  return (
    <div className={composerColumn}>
      {held.slice(0, 3).map((change) => (
        <HeldChangeNotice agent={agent} change={change} key={`${change.runId}:${change.operation}`} onChanged={onChanged} />
      ))}
      {blocked && <AgentBlockerNotice agent={agent} onOpenPlugin={onOpenPlugin} />}
      {failed && failedKind && (
        <Notice
          actions={[{ label: "Review runs", onClick: onReviewRuns }]}
          className="my-2"
          onDismiss={close(failedKind)}
          title={failures === 1 ? "The last run failed" : `The last ${failures} runs failed`}
          tone="warning"
        >
          Its run history says what blocked it. The agent stays on, and its next run starts as usual.
        </Notice>
      )}
      {recovery && <AgentRecoveryNotice agent={agent} onDismiss={reviewRuns ? undefined : close("missed-schedules")} onReviewRuns={onReviewRuns} />}
      {disabled && (
        <Notice
          actions={[{ label: turningOn ? "Turning on..." : "Turn on", onClick: () => void turnOn(), disabled: turningOn }]}
          className="my-2"
          onDismiss={close("disabled")}
          tone="info"
        >
          {error ?? "This agent is disabled. It keeps its history but won't run until it's turned on."}
        </Notice>
      )}
    </div>
  );
}

/**
 * A change an earlier run sent whose outcome Puffle could not confirm. Later
 * runs will not repeat it, so the agent cannot finish that work until its owner
 * checks the service and says what happened. Never cleared by itself.
 */
function HeldChangeNotice({ agent, change, onChanged }: { agent: Agent; change: AgentHeldChange; onChanged: (agent: Agent) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const service = change.service ?? "the connected service";
  const what = change.tool ? `${change.tool} on ${change.connection ?? service}` : `A change on ${service}`;
  const when = change.finishedAt ? new Date(change.finishedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : null;
  const release = (outcome: "not_sent" | "done") => async () => {
    setBusy(true);
    setError(null);
    try { onChanged(await releaseAgentHeldChange(agent.agentId, change, outcome)); }
    catch { setError("That did not save. Try again."); setBusy(false); }
  };
  return (
    <Notice
      actions={[
        { label: "It was not sent", onClick: () => void release("not_sent")(), disabled: busy },
        { label: "It was done", onClick: () => void release("done")(), disabled: busy },
      ]}
      className="my-2"
      title="A change from an earlier run is on hold"
      tone="warning"
    >
      {error ?? `Puffle could not confirm the outcome of ${what}${when ? ` (run on ${when})` : ""}. Check ${service} before choosing an answer. Your answer lets later runs try this change again; it does not rerun this finished run.`}
    </Notice>
  );
}
