import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { type PostHogEventSink } from "./posthog-events.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";

/** Why the runtime stopped a session's cloud browser and started another. */
export type CloudBrowserReplacedReason =
  | "provider_stopped"
  | "provider_not_found"
  | "endpoint_missing"
  | "sweep_claimed"
  | "expiring"
  | "unresponsive"
  | "owner_mismatch"
  | "not_private"
  | "profile_mismatch"
  | "shared_browser_changed";

export interface CloudBrowserReplacedInput {
  readonly orgId: string;
  readonly sessionId: string;
  /** The verified principal that owns the browser, never a model argument. */
  readonly memberId: string;
  readonly reason: CloudBrowserReplacedReason;
  readonly previousGeneration: number;
  readonly generation: number;
}

const safeId = (value: string): string | undefined =>
  value.length <= 256 && /^[A-Za-z0-9_.:@-]+$/u.test(value) ? value : undefined;

/**
 * Records one browser reset so its frequency and cause can be measured. It
 * carries the org, the chat, the two generations and one fixed reason. No page
 * content, provider error text or profile identifier is accepted.
 */
export function captureCloudBrowserReplaced(
  input: CloudBrowserReplacedInput,
  sink: PostHogEventSink | undefined = diagnosticPostHogEventSink({ orgId: input.orgId, sessionId: input.sessionId, memberId: input.memberId }),
  env: NodeJS.ProcessEnv = process.env
): void {
  const sessionId = safeId(input.sessionId);
  if (sink === undefined || sessionId === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(input.orgId)) return;
  const release = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  try {
    sink.capture({
      distinctId: `org:${input.orgId}:cloud_browser`,
      event: "cloud_browser_replaced",
      properties: {
        puffle_organization_id: input.orgId,
        environment: errorAlertEnvironment(env),
        release: /^[A-Za-z0-9_.:-]{1,160}$/u.test(release) ? release : "unknown",
        chat_id: sessionId,
        $ai_session_id: sessionId,
        reason: input.reason,
        previous_generation: input.previousGeneration,
        generation: input.generation,
        $process_person_profile: false
      },
      groups: { organization: input.orgId },
      disableGeoip: true
    });
  } catch { return; }
}
