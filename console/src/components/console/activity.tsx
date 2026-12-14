"use client";

import { useEffect, useState } from "react";
import type { ActivityTiming } from "@/lib/activity-timing";
import { activityDetail, activityLabel, activityProgress, connectionActivityStatus, pluginActivityStatus, browserActivityStatus, skillExecutionActivityStatus } from "@/lib/activity";
import { cn } from "@/lib/utils";
import { SkillRunReceipt } from "./skill-run-receipt";
import { CodeActivity } from "./code-activity";
import { isFileChangeTool } from "@/lib/code-activity";

export interface ActivityProps {
  /** The tool that was called, as the model named it. */
  toolName: string;
  input: unknown;
  output?: unknown;
  state: "running" | "done" | "failed";
  /** Why a failed call failed, in one line. */
  errorText?: string;
  timing?: ActivityTiming;
  interrupted?: boolean;
  /** Lets a settled command or file change read its details back from the stream. */
  callId?: string;
}

/**
 * A call as a line of activity rather than a card.
 *
 * Puffle's calls are how it works, not what it said, so the transcript reads
 * like the trace beside it: one shimmering line while the call is running, the
 * same line settled once it is done. Shell calls also show their command in
 * the existing work disclosure; raw results remain out of the activity line.
 */
export function Activity({ toolName, callId, input, output, state, errorText, timing, interrupted }: ActivityProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (toolName !== "run" || state !== "running" || timing?.startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [toolName, state, timing?.startedAt]);
  const elapsed = timing && (timing.finishedAt !== undefined || state === "running")
    ? Math.max(0, Math.floor(((timing.finishedAt ?? now) - timing.startedAt) / 1_000)) : undefined;
  const label = activityLabel(toolName, input, output);
  const detail = activityDetail(toolName, input, output);
  const progress = activityProgress(toolName, output);
  const browserStatus = state !== "running" ? browserActivityStatus(toolName, output, errorText) : undefined;
  const status = browserStatus ?? (state === "done" ? pluginActivityStatus(toolName, output) ?? skillExecutionActivityStatus(toolName, output) ?? connectionActivityStatus(toolName, output) : undefined);
  const failed = (state === "failed" && browserStatus?.failed !== false) || status?.failed === true;
  const shell = toolName === "bash" || toolName === "shell";

  const codeCard = state !== "running" && (shell || isFileChangeTool(toolName));
  const labelText = (
    <span className={cn("min-w-0 break-words", failed ? "text-destructive" : "text-muted-foreground")}>
      {toolName === "run" ? label : state === "failed" && failed && (browserStatus === undefined || browserStatus.label === "Browser operation failed") ? `${label}, and it failed` : status === undefined ? label : `${label} · ${status.label}`}
    </span>
  );

  return (
    <div className="not-prose flex min-w-0 flex-wrap items-baseline gap-2 text-body" data-activity-state={failed ? "failed" : state === "running" ? "running" : "done"}>
      {state === "running" ? (
        <span className="min-w-0 break-words text-muted-foreground">{label}</span>
      ) : codeCard ? <CodeActivity toolName={toolName} callId={callId} input={input} output={output} summary={labelText} /> : labelText}
      {toolName === "run" && <span className="text-caption text-muted-foreground/70">{state === "running" ? "Running" : interrupted ? "Stopped" : failed ? status?.label.replace(/^Operation failed/u, "Failed") ?? "Failed" : status?.label ?? "Finished"}{elapsed === undefined ? "" : ` · ${elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`}`}</span>}
      {toolName === "run" && detail && <details className="basis-full min-w-0 text-caption text-muted-foreground">
        <summary className="cursor-pointer select-none">View query or command</summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 p-3"><code>{detail}</code></pre>
      </details>}
      {toolName !== "run" && (progress ?? detail) !== undefined && (progress ?? detail) !== label && (shell || !label.endsWith(`: ${progress ?? detail}`)) && status === undefined && !codeCard && (
        shell ? <code className="min-w-0 basis-full whitespace-pre-wrap break-words text-muted-foreground/70 text-caption">{detail}</code>
          : <span className="min-w-0 basis-full break-words text-muted-foreground/70 text-caption">{progress ?? detail}</span>
      )}
      {failed && errorText !== undefined && (
        <span className="truncate text-muted-foreground text-caption">{errorText}</span>
      )}
      {toolName !== "run" && interrupted && state !== "running" && (
        <span className="text-caption text-muted-foreground/70">Stopped</span>
      )}
      {state !== "running" && ["skill", "run_skill", "workspace_skill"].includes(toolName) && <SkillRunReceipt output={output} />}
    </div>
  );
}
