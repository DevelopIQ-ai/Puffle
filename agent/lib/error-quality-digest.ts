import { claimOperatorQualityDigest, pruneOperatorIncidents } from "@puffle/memory";
import { errorAlertEnvironment, errorAlertWebhook } from "./error-alert-routing.ts";
import { FAILURE_DETAILS, failureCode } from "./incident-classification.ts";

/** Claim before sending: scheduler retries must not duplicate an ambiguous POST. */
export async function sendErrorQualityDigest(dependencies: {
  env?: NodeJS.ProcessEnv; claim?: typeof claimOperatorQualityDigest; fetch?: typeof globalThis.fetch;
} = {}): Promise<void> {
  const env = dependencies.env ?? process.env;
  const webhook = errorAlertWebhook(env, "operator");
  const environment = errorAlertEnvironment(env);
  if (!webhook) {
    await pruneOperatorIncidents(environment);
    return;
  }
  const rows = await (dependencies.claim ?? claimOperatorQualityDigest)(environment);
  if (!rows.length) return;
  const text = [
    `<!channel> Puffle ${environment}: daily quality digest`,
    `Window: ${rows[0]!.windowStart} to ${rows[0]!.windowEnd} (UTC)`,
    ...rows.slice(0, 20).map(row => `${row.operation}: ${FAILURE_DETAILS[failureCode(row.failureCode, "reply_cannot")].reason} ${row.occurrences} occurrences; ${row.affectedWorkspaces} affected workspaces.`),
    ...(rows.length > 20 ? [`${rows.length - 20} additional groups are available in diagnostics.`] : []),
    "Review production_incident events in PostHog for examples."
  ].join("\n");
  const response = await (dependencies.fetch ?? fetch)(webhook, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
    signal: AbortSignal.timeout(3_000) });
  if (!response.ok) throw new Error("quality digest delivery failed");
}
