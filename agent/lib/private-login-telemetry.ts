import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { incidentErrorDetail } from "./incident-classification.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";
import type { PostHogEventSink } from "./posthog-events.ts";

export type PrivateLoginAction = "prepare" | "submit" | "submit_saved" | "start" | "check" | "done" | "cancel" | "restart" | "auto_sign_in";
export type PrivateLoginStep = "email" | "email_password" | "password" | "code" | "fields" | "browser" | "waiting";

export interface PrivateLoginTelemetryInput {
  readonly orgId: string;
  /** The verified member, never a request value. */
  readonly memberId?: string;
  readonly sessionId?: string;
  readonly action: PrivateLoginAction;
  readonly outcome: "succeeded" | "failed";
  /** The kind of sign-in form the card was showing. */
  readonly step?: PrivateLoginStep;
  /** Where the person asked to keep the login, or "none" when they left the box unchecked. */
  readonly saveChoice?: "personal" | "organization" | "none";
  readonly saveResult?: "saved" | "refused";
  /** The store's refusal code, such as value_too_short. */
  readonly saveErrorCode?: string;
  /** How many saved logins the card was offered, never which. */
  readonly savedLoginChoices?: number;
  /** The website's host, such as account.premierleague.com. */
  readonly website?: string;
  /** Why an automatic sign-in with a saved login stopped, as a fixed word such as choose_login. */
  readonly autoSignInReason?: string;
  /** Whether a person was in the run. An unattended run signs in with the organization's login only. */
  readonly unattended?: boolean;
  readonly durationMs?: number;
  /** A failure's cause. Only its class, code and a slug of its first line leave this module. */
  readonly cause?: unknown;
  /** Everything the person typed into this request, so a cause that repeats one is dropped. */
  readonly secrets?: readonly string[];
}

const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u;
const ID = /^[A-Za-z0-9_.:@-]{1,256}$/u;
const CODE = /^[a-z][a-z0-9_]{0,47}$/u;
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;

/**
 * A stable, groupable label for a failure: the first line of its message,
 * lower-cased to letters and underscores. It carries no free text, and a
 * message that repeats anything the person typed becomes `redacted`.
 */
export function privateLoginFailureReason(cause: unknown, secrets: readonly string[] = []): string | undefined {
  if (!(cause instanceof Error)) return undefined;
  if (secrets.some((secret) => secret.length >= 3 && cause.message.includes(secret))) return "redacted";
  const line = incidentErrorDetail(cause)?.message;
  const slug = line?.toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 64);
  return slug === undefined || slug === "" ? undefined : slug;
}

/**
 * Emits one PostHog event for a private sign-in step. It is an ordinary event
 * and never a production incident: a wrong password or a stuck website is
 * something a person can fix, and must not page anyone. No value the person
 * typed, no email, and no error prose is ever accepted.
 */
export function capturePrivateLoginTelemetry(
  input: PrivateLoginTelemetryInput,
  sink: PostHogEventSink | undefined = diagnosticPostHogEventSink({ orgId: input.orgId, memberId: input.memberId, sessionId: input.sessionId }),
  env: NodeJS.ProcessEnv = process.env
): void {
  if (sink === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(input.orgId)) return;
  const sessionId = input.sessionId !== undefined && ID.test(input.sessionId) ? input.sessionId : undefined;
  const website = input.website !== undefined && HOST.test(input.website) ? input.website : undefined;
  const durationMs = input.durationMs !== undefined && Number.isSafeInteger(input.durationMs) && input.durationMs >= 0 && input.durationMs <= 3_600_000
    ? input.durationMs : undefined;
  const choices = input.savedLoginChoices !== undefined && Number.isSafeInteger(input.savedLoginChoices) && input.savedLoginChoices >= 0 && input.savedLoginChoices <= 2
    ? input.savedLoginChoices : undefined;
  const detail = input.outcome === "failed" ? incidentErrorDetail(input.cause) : undefined;
  const reason = input.outcome === "failed" ? privateLoginFailureReason(input.cause, input.secrets) : undefined;
  const release = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  try {
    sink.capture({
      distinctId: `org:${input.orgId}:private_login`,
      event: input.outcome === "succeeded" ? "private_login_step_succeeded" : "private_login_step_failed",
      properties: {
        puffle_organization_id: input.orgId,
        environment: errorAlertEnvironment(env),
        release: /^[A-Za-z0-9_.:-]{1,160}$/u.test(release) ? release : "unknown",
        action: input.action,
        ...(sessionId === undefined ? {} : { chat_id: sessionId, $ai_session_id: sessionId }),
        ...(input.step === undefined ? {} : { step: input.step }),
        ...(input.saveChoice === undefined ? {} : { save_choice: input.saveChoice }),
        ...(input.saveResult === undefined ? {} : { save_result: input.saveResult }),
        ...(input.saveErrorCode !== undefined && CODE.test(input.saveErrorCode) ? { save_error_code: input.saveErrorCode } : {}),
        ...(choices === undefined ? {} : { saved_login_choices: choices }),
        ...(website === undefined ? {} : { website_host: website }),
        ...(input.autoSignInReason !== undefined && CODE.test(input.autoSignInReason) ? { auto_sign_in_reason: input.autoSignInReason } : {}),
        ...(typeof input.unattended === "boolean" ? { unattended: input.unattended } : {}),
        ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        ...(detail?.name !== undefined && NAME.test(detail.name) ? { error_name: detail.name } : {}),
        ...(detail?.code !== undefined && CODE.test(detail.code) ? { error_code: detail.code } : {}),
        ...(reason === undefined ? {} : { error_reason: reason }),
        $process_person_profile: false
      },
      groups: { organization: input.orgId },
      disableGeoip: true
    });
  } catch { return; }
}
