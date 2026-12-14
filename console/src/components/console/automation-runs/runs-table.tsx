"use client";

import { DataTable } from "@/components/ui/data-table";
import { StatusPill } from "@/components/ui/status-pill";
import type { AgentRunSummary } from "@/lib/console-api";
import { workedLabel } from "@/lib/activity";
import { TruncatedText } from "../automations-list/truncated-text";
import { dateLabel, runFailure, runStatus } from "./run-status";

/**
 * One row per occurrence in an automation's conversation.
 */
export function RunsTable({
  runs,
  busy = false,
  loading = false,
  onOpen,
}: {
  runs: AgentRunSummary[];
  busy?: boolean;
  /** Draws the list's own shape while the runs are on their way. */
  loading?: boolean;
  onOpen: (runId: string) => void;
}) {
  return (
    <DataTable
      bleed
      loading={loading}
      columns={[
        {
          key: "ran",
          header: "Ran at",
          width: "w-[26%]",
          render: (run) => dateLabel(run.createdAt),
        },
        {
          key: "outcome",
          header: "Outcome",
          width: "w-[36%]",
          render: (run) => {
            const failure = runFailure(run);
            const delivered = (run.deliveries ?? []).filter(delivery => delivery.status === "delivered");
            const outcome = failure ?? (delivered.length ? `Delivered to ${delivered.map(delivery => delivery.channelName ?? delivery.target ?? delivery.type).join(", ")}`
              : run.status === "running" || run.status === "queued" ? "In progress" : "View result in conversation");
            return (
              <div className="flex min-w-0 flex-col justify-center py-1">
                <button
                  className={`flex w-full min-w-0 items-center overflow-hidden text-left transition-colors group-hover:text-foreground${failure ? " text-destructive" : ""}`}
                  disabled={busy}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpen(run.runId);
                  }}
                  type="button"
                >
                  {run.error?.code === "automation_dependency_failed" || run.error?.code === "service_unavailable"
                    ? <span className="min-w-0 whitespace-normal break-words">{outcome}</span>
                    : <TruncatedText className="flex-1" text={outcome} />}
                </button>
                {run.modelNotice && <span className="mt-1 whitespace-normal text-muted-foreground">{run.modelNotice}</span>}
                {run.retries && <span className="mt-1 whitespace-normal text-muted-foreground">{runRetryLabel(run.retries)}</span>}
                {run.providerRefusals && run.providerRefusals.length > 0 && (
                  <span className="mt-1 whitespace-normal text-muted-foreground">{providerRefusalLabel(run.providerRefusals)}</span>
                )}
                {run.releasedChanges?.map((change) => (
                  <span className="mt-1 whitespace-normal text-muted-foreground" key={`${change.releasedAt}:${change.tool}`}>{releasedChangeLabel(change)}</span>
                ))}
              </div>
            );
          },
        },
        {
          key: "duration",
          align: "center",
          header: "Duration",
          width: "w-[18%]",
          render: (run) => {
            const duration = run.startedAt && run.finishedAt
              ? workedLabel(Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1_000))).replace(/^Worked for /, "") : "-";
            const work = runWorkLabel(run.usage);
            return work === null ? duration : (
              <div className="flex flex-col items-center py-1">
                <span>{duration}</span>
                <span className="text-muted-foreground" title={runWorkTitle(run.usage!)}>{work}</span>
              </div>
            );
          },
        },
        {
          key: "status",
          header: "Status",
          // As in the agents list: a narrow last column, each state under its heading.
          width: "w-[140px]",
          render: (run) => (
            <StatusPill className="capitalize" tone={run.status === "completed" ? "positive" : run.status === "failed" ? "negative" : "neutral"}>
              {runStatus(run)}
            </StatusPill>
          ),
        },
      ]}
      minWidth="min-w-[560px]"
      onRowClick={(run) => onOpen(run.runId)}
      rowKey={(run) => run.runId}
      rows={runs}
    />
  );
}

const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

/** "142K tokens · $0.03": the model work a run took, when it was recorded. */
export function runWorkLabel(usage: AgentRunSummary["usage"]): string | null {
  if (!usage || usage.modelCalls === 0) return null;
  const tokens = `${compactTokens.format(usage.inputTokens + usage.outputTokens)} tokens`;
  return usage.costUsd === undefined ? tokens : `${tokens} · $${usage.costUsd < 0.01 && usage.costUsd > 0 ? "<0.01" : usage.costUsd.toFixed(2)}`;
}

function runWorkTitle(usage: NonNullable<AgentRunSummary["usage"]>): string {
  return `${usage.modelCalls} model ${usage.modelCalls === 1 ? "call" : "calls"}${usage.model ? ` on ${usage.model}` : ""}: ${usage.inputTokens.toLocaleString("en")} input tokens (${usage.cacheReadTokens.toLocaleString("en")} from cache), ${usage.outputTokens.toLocaleString("en")} output tokens`;
}

const RETRY_REASONS: Record<string, string> = {
  turn_failed: "the first attempt failed before doing anything",
  session_failed: "the worker stopped reporting",
  session_start_failed: "the first attempt could not start"
};

/** "Retried once: <why>", from the runtime's own record of the attempt. */
export function runRetryLabel(retries: { count: number; reason: string; message: string | null }): string {
  const times = retries.count === 1 ? "once" : `${retries.count} times`;
  return `Retried ${times}: ${retries.message ?? RETRY_REASONS[retries.reason] ?? retries.reason.replaceAll("_", " ")}`;
}

const REFUSAL_REASONS: Record<number, string> = { 429: "rate-limited", 401: "rejected the sign-in for", 403: "refused" };

/** "flaky-meter rate-limited 1 call (HTTP 429)", from the runtime's own record of the refusals. */
export function providerRefusalLabel(refusals: readonly { service: string; tool: string; status: number }[]): string {
  const first = refusals[0]!;
  const same = refusals.every((refusal) => refusal.service === first.service && refusal.status === first.status);
  const calls = refusals.length === 1 ? "1 call" : `${refusals.length} calls`;
  return same
    ? `${first.service} ${REFUSAL_REASONS[first.status] ?? "refused"} ${calls} (HTTP ${first.status})`
    : `Providers refused ${calls} (${[...new Set(refusals.map((refusal) => `HTTP ${refusal.status}`))].join(", ")})`;
}

export function releasedChangeLabel(change: { service: string | null; tool: string | null; outcome: "not_sent" | "done" }): string {
  const what = change.tool ? `${change.tool} on ${change.service ?? "the service"}` : `A change on ${change.service ?? "the service"}`;
  return `${what}: the owner marked it ${change.outcome === "done" ? "done" : "not sent"}`;
}
