import { errorAlertEnvironment, isErrorAlertWebhook } from "../../../../agent/lib/error-alert-routing";
import { consoleOrigin } from "../../../../agent/lib/console-origin";

/**
 * Where a `/feedback` note goes: one internal Slack incoming webhook owned by
 * the deployment, never a customer's own Slack connection. The note is a
 * member talking to the people who build Puffle, so it leaves the tenant on
 * purpose, and nothing but what they typed and who they are goes with it.
 */

export type FeedbackDeliveryFailure = "not_configured" | "request_failed";
export interface FeedbackDelivery { readonly delivered: boolean; readonly failure?: FeedbackDeliveryFailure }

export interface FeedbackReport {
  /** Exactly what the member typed after the command. */
  readonly note: string;
  /** The chat it was typed in, when this deployment knows its own origin. */
  readonly chatUrl: string | null;
  readonly personName: string | null;
  readonly personEmail: string | null;
  readonly organizationName: string | null;
  readonly organizationId: string;
  readonly environment: string;
}

export interface FeedbackDeliveryOptions {
  readonly webhookUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
}

/** The channel this deployment sends member feedback to, or undefined. */
export function feedbackSlackWebhook(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const webhook = env.PUFFLE_FEEDBACK_SLACK_WEBHOOK_URL?.trim();
  return webhook && isErrorAlertWebhook(webhook) ? webhook : undefined;
}

/** The chat a note was typed in, as a link, or null when the origin is unknown. */
export function feedbackChatUrl(sessionId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const origin = consoleOrigin(env);
  return origin === null ? null : `${origin}/chats/${encodeURIComponent(sessionId)}`;
}

/** Slack reads three characters as markup, so member text is escaped once. */
function escaped(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The message the channel receives. The note is quoted line by line, because
 * Slack ends a quote at the first line that does not open with one and a
 * member's paragraph would otherwise leave the block halfway through.
 */
export function feedbackSlackText(report: FeedbackReport): string {
  const who = escaped(report.personName ?? report.personEmail ?? "a member");
  const address = report.personName !== null && report.personEmail !== null ? ` (${escaped(report.personEmail)})` : "";
  const workspace = escaped(report.organizationName ?? report.organizationId);
  const environment = report.environment === "production" ? "" : ` (${escaped(report.environment)})`;
  return [
    `Puffle feedback${environment} from ${who}${address} in ${workspace}`,
    ...report.note.split("\n").map((line) => `> ${escaped(line)}`),
    report.chatUrl === null
      ? "Chat: not linked, because this chat had not started when the note was sent"
      : `Chat: <${report.chatUrl}|Open the chat>`,
    `Workspace: \`${escaped(report.organizationId)}\``
  ].join("\n");
}

/** Posts one note. A deployment with no channel configured never attempts it. */
export async function deliverFeedback(
  report: FeedbackReport,
  options: FeedbackDeliveryOptions = {}
): Promise<FeedbackDelivery> {
  const webhook = options.webhookUrl ?? feedbackSlackWebhook(options.env ?? process.env);
  if (webhook === undefined || !isErrorAlertWebhook(webhook)) return { delivered: false, failure: "not_configured" };
  try {
    const response = await (options.fetch ?? globalThis.fetch)(webhook, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: feedbackSlackText(report), unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000)
    });
    return response.ok ? { delivered: true } : { delivered: false, failure: "request_failed" };
  } catch {
    // Slack being unreachable is the member's problem to retry, not an incident.
    return { delivered: false, failure: "request_failed" };
  }
}

/** The deployment target the note came from, for the channel to read. */
export function feedbackEnvironment(env: NodeJS.ProcessEnv = process.env): string {
  return errorAlertEnvironment(env);
}
