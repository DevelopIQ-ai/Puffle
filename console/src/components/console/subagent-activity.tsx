"use client";

import { Shimmer } from "@/components/ai-elements/shimmer";
import { Activity, type ActivityProps } from "@/components/console/activity";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { activityDetail, activityLabel, browserActivityStatus } from "@/lib/activity";
import type { SessionToken } from "@/lib/eve-chat";
import { findSubagentCall, followSubagentStream, isWorkingAgentReceipt, type SubagentCall, type SubagentProgress, type SubagentStep } from "@/lib/subagent-activity";
import { cn } from "@/lib/utils";
import { ChevronDownIcon } from "@/components/ui/icons";
import { useEffect, useState } from "react";

export interface SubagentActivityProps {
  /** The parent's call, as the activity row it would otherwise be. */
  activity: ActivityProps;
  /** Where the child's stream is, when the parent's stream has said. */
  call?: SubagentCall;
  /** The parent session and call id, to look the child up when the stream has not been read. */
  sessionId?: string;
  callId?: string;
  getToken?: SessionToken;
  /** Calls in the newest background turn follow immediately on a settled chat. */
  autoOpen?: boolean;
  /** The newest turn resolves missing calls with one parent-stream read. */
  sharedLookup?: { complete: boolean; slow: boolean; retry: () => void };
}

/**
 * A hand-off to a sub-agent, with what the sub-agent is doing underneath it.
 *
 * The parent's stream says only that it called a sub-agent and, minutes later,
 * what came back. The child's own stream says what it did in between, so the
 * row opens itself while the call is running and follows that stream, and a
 * settled call fetches it on the first click rather than for every old turn.
 */
export function SubagentActivity({ activity, call: announced, sessionId, callId, getToken, autoOpen = false, sharedLookup }: SubagentActivityProps) {
  const [progress, setProgress] = useState<SubagentProgress | undefined>(undefined);
  const [open, setOpen] = useState(activity.state === "running" || (autoOpen && isWorkingAgentReceipt(activity.output)));
  const [found, setFound] = useState<SubagentCall | null | undefined>(undefined);
  const [retryCount, setRetryCount] = useState(0);
  const running = activity.state === "running" || (open && found !== null && isWorkingAgentReceipt(activity.output) && progress?.caughtUp === true && !progress.settled);
  const call = announced ?? found ?? undefined;
  const lookup = sharedLookup === undefined && announced === undefined && found === undefined && open &&
    sessionId !== undefined && callId !== undefined && getToken !== undefined;

  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    void findSubagentCall({ sessionId, callId, token: getToken, signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setFound(result ?? null); })
      .catch(() => { if (!controller.signal.aborted) setFound(null); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookup, sessionId, callId, retryCount]);

  const follow = call !== undefined && getToken !== undefined && (running || open);

  useEffect(() => {
    if (!follow) return;
    const controller = new AbortController();
    void followSubagentStream({
      path: call.childStreamPath,
      token: getToken,
      signal: controller.signal,
      onProgress: setProgress
    }).catch(() => undefined);
    return () => controller.abort();
    // The stream is identified by its path; a new token is fetched per connect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [follow, call?.childStreamPath, retryCount]);

  const label = activityLabel(activity.toolName, activity.input, activity.output);
  const detail = activityDetail(activity.toolName, activity.input);
  const steps = progress?.caughtUp === true ? progress.steps : [];
  const groups = groupSteps(steps);
  const summary = steps.length === 0 ? label : `${label} · ${stepCount(steps)}`;
  const unavailable = (call === undefined && (found === null || sharedLookup?.complete === true)) || progress?.unavailable === true;
  const retry = () => {
    if (call === undefined) {
      if (sharedLookup === undefined) setFound(undefined);
      else sharedLookup.retry();
    }
    setProgress(undefined);
    setRetryCount((count) => count + 1);
  };

  const canLookUp = sessionId !== undefined && callId !== undefined && getToken !== undefined;
  if (call === undefined && !canLookUp) {
    return <Activity {...activity} />;
  }

  return (
    <Collapsible className="not-prose" data-subagent-call={call?.callId ?? callId} onOpenChange={setOpen} open={open}>
      <CollapsibleTrigger className="group flex min-w-0 max-w-full items-baseline gap-2 text-left text-body">
        <span className={cn("shrink-0 whitespace-nowrap", activity.state === "failed" ? "text-destructive" : "text-muted-foreground")}>
          {running
            ? <Shimmer as="span" duration={1}>{summary}</Shimmer>
            : activity.state === "failed" ? `${label}, and it failed` : summary}
        </span>
        {detail !== undefined && activity.state !== "failed" && (
          <span className="min-w-0 truncate text-muted-foreground/70 text-caption">{detail}</span>
        )}
        <ChevronDownIcon className="size-3.5 shrink-0 self-center text-muted-foreground/70 transition group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden">
        <div
          aria-label="Subagent work"
          className="mt-1.5 flex max-h-64 flex-col gap-1 overflow-y-auto overscroll-none border-border border-l pl-3 pr-2"
        >
          {unavailable && (
            <div className="flex items-center gap-2 text-muted-foreground text-body">
              <span>Background work status is unavailable.</span>
              <button className="underline underline-offset-2" onClick={retry} type="button">Try again</button>
            </div>
          )}
          {call === undefined && sharedLookup?.slow === true && !unavailable && (
            <div className="flex items-center gap-2 text-muted-foreground text-body">
              <span>Still looking for background work...</span>
              <button className="underline underline-offset-2" onClick={retry} type="button">Try again</button>
            </div>
          )}
          {progress?.reconnecting === true && !unavailable && (
            <span className="text-muted-foreground text-body">Reconnecting to background work...</span>
          )}
          {groups.length === 0 && !unavailable && (call !== undefined || sharedLookup?.slow !== true) && progress?.reconnecting !== true && (
            running
              ? <Shimmer as="span" className="text-body" duration={1}>Getting started...</Shimmer>
              : <span className="text-muted-foreground text-body">{progress?.caughtUp === true ? "It answered without calling any tools" : "Loading what it did..."}</span>
          )}
          {groups.map((group, index) => (
            group.length === 1
              ? <Activity {...group[0]} key={index} />
              : <StepGroup key={index} steps={group} />
          ))}
          {progress?.text !== undefined && !running && (
            <p className="line-clamp-3 text-muted-foreground/80 text-caption">{progress.text}</p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function stepCount(steps: readonly SubagentStep[]): string {
  return steps.length === 1 ? "1 step" : `${steps.length} steps`;
}

/** Adjacent steps that read the same fold into one line with a count. */
function groupSteps(steps: readonly SubagentStep[]): SubagentStep[][] {
  const groups: SubagentStep[][] = [];
  for (const step of steps) {
    const last = groups.at(-1);
    if (
      last !== undefined
      && step.state !== "failed"
      && last[0].state !== "failed"
      && !(step.toolName === "browser" && (step.state === "running" || last[0].state === "running"))
      && browserActivityStatus(step.toolName, step.output) === undefined
      && browserActivityStatus(last[0].toolName, last[0].output) === undefined
      && activityLabel(last[0].toolName, last[0].input, last[0].output) === activityLabel(step.toolName, step.input, step.output)
    ) {
      last.push(step);
    } else {
      groups.push([step]);
    }
  }
  return groups;
}

function StepGroup({ steps }: { steps: readonly SubagentStep[] }) {
  const first = steps[0];
  if (first === undefined) return null;
  const label = activityLabel(first.toolName, first.input, first.output);
  const summary = `${label} · ${steps.length} calls`;
  const running = steps.some((step) => step.state === "running");

  return (
    <Collapsible className="not-prose">
      <CollapsibleTrigger className="group flex items-center gap-1.5 text-body">
        {running
          ? <Shimmer as="span" duration={1}>{summary}</Shimmer>
          : <span className="text-muted-foreground">{summary}</span>}
        <ChevronDownIcon className="size-3.5 text-muted-foreground/70 transition group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden">
        <div aria-label={summary} className="mt-1.5 flex max-h-48 flex-col gap-1 overflow-y-auto border-border border-l pl-3">
          {steps.map((step, index) => <Activity {...step} key={index} />)}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
