import type { AgentRun, AgentRunSummary } from "@/lib/console-api";
import { agentErrorMessage } from "@/lib/agent-error-message";
import { replyFailureMessage } from "@/lib/model-failure-message";

/** What one run is called in the console: its status, or what it is waiting for. */
export function runStatus(run: AgentRunSummary | AgentRun): string {
  if (isWaitingForPerson(run)) return "Waiting for you";
  if (needsInput(run)) return "Needs input";
  if (run.error?.code === "authorization_required") return "Needs approval";
  return run.status;
}

/** A run parked on cards a person must answer. It is still the same run, and it resumes when they do. */
export function isWaitingForPerson(run: AgentRunSummary | AgentRun): boolean {
  return run.waiting != null;
}

/** A run that stopped to ask a question rather than guessing. */
export function needsInput(run: AgentRunSummary | AgentRun): boolean {
  return run.error?.code === "input_requested";
}

/** A run still being worked on, which the pane keeps refreshing. */
export function isActiveRun(run: AgentRunSummary): boolean {
  return run.status === "queued" || run.status === "running";
}

/** When a run happened, in the reader's own locale. */
export function dateLabel(date: string): string {
  return new Date(date).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** One delivery of a result, as "Slack · Workspace · #channel · delivered". */
export function deliveryLabel(delivery: NonNullable<AgentRun["deliveries"]>[number]): string {
  const service = delivery.type === "slack" ? "Slack" : delivery.type;
  const destination = delivery.channelName
    ? `${delivery.type === "slack" && !delivery.channelName.startsWith("#") ? "#" : ""}${delivery.channelName}`
    : delivery.target;
  return [service, delivery.workspaceName, destination, delivery.status].filter(Boolean).join(" · ");
}

/**
 * Why a run did not do its job, in one line: the run's own error, or the
 * destinations it could not reach. A run opens its chat, and the chat carries
 * the work rather than the delivery, so the list is where this is readable.
 */
export function runFailure(run: AgentRunSummary | AgentRun): string | null {
  // Waiting on a person is a state the status already names, not a failure.
  if (isWaitingForPerson(run) || needsInput(run) || run.error?.code === "authorization_required") return null;
  const failed = (run.deliveries ?? []).filter((delivery) => delivery.status === "failed");
  const undelivered = failed
    .map((delivery) => {
      const where = delivery.channelName ?? delivery.target ?? delivery.workspaceName ?? delivery.type;
      const why = delivery.error?.message ?? delivery.error?.code;
      return why ? `${where}: ${agentErrorMessage(why, "Delivery failed.")}` : `${where} could not be reached`;
    })
    .join("; ");
  if (undelivered) return `Not delivered to ${undelivered}`;
  const error = run.error?.message ?? run.error?.code;
  return error ? agentErrorMessage(error, replyFailureMessage(error) ?? replyFailureMessage(run.error?.code ?? "") ?? "Run failed.") : null;
}
