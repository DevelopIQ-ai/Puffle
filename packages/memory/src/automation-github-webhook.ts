const objectEvents = ["release", "check_run", "check_suite", "workflow_job", "workflow_run", "deployment_status", "deployment"] as const;
const supportedEvents = new Set<string>([...objectEvents, "pull_request", "pull_request_review", "pull_request_review_comment",
  "pull_request_review_thread", "issues", "issue_comment", "discussion", "discussion_comment", "fork", "push"]);

export class AutomationWebhookFilterError extends Error {}

/** GitHub signs the body, not its event header. Ambiguous bodies stay untyped. */
export function automationGitHubWebhookEvent(payload: unknown): string {
  const body = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const has = (key: string) => body[key] !== null && typeof body[key] === "object" && !Array.isArray(body[key]);
  if (has("pull_request")) return has("review") ? "pull_request_review" : has("comment") ? "pull_request_review_comment"
    : has("thread") ? "pull_request_review_thread" : "pull_request";
  if (has("issue")) return has("comment") ? "issue_comment" : "issues";
  if (has("discussion")) return has("comment") ? "discussion_comment" : "discussion";
  for (const key of objectEvents) if (has(key)) return key;
  if (has("forkee")) return "fork";
  if (typeof body.ref === "string" && typeof body.before === "string" && typeof body.after === "string" && Array.isArray(body.commits)) return "push";
  return "delivery";
}

export function validateAutomationGitHubWebhookFilters(trigger: { type: string; config: unknown }, scheme: string): void {
  if (trigger.type !== "webhook" || scheme !== "github") return;
  const events = (trigger.config as { events?: unknown } | null)?.events;
  const unsupported = Array.isArray(events) ? events.filter(event => typeof event !== "string" || !supportedEvents.has(event)) : [];
  if (unsupported.length) throw new AutomationWebhookFilterError(`GitHub event filters cannot identify ${unsupported.join(", ")} from its signed body. Use a supported event or remove the event filter to receive every delivery.`);
}
