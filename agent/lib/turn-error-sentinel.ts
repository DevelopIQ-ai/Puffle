import { errorAlertEnvironment, errorAlertWebhook } from "./error-alert-routing.ts";
import { failureCode, type FailureCode, type IncidentErrorDetail } from "./incident-classification.ts";
import { reportErrorIncident, type IncidentDependencies } from "./production-incident.ts";
import { admitScopedProductionIncident } from "./production-incident-receipts.ts";
import type { TelemetryIdentity } from "./posthog-telemetry-identity.ts";
import { registerShutdownTask } from "./shutdown.ts";
import { isMemberStopFailureData, turnSequenceOf } from "./turn-stop.ts";

export interface SentinelReport {
  readonly sessionId: string;
  readonly orgId: string;
  readonly ownerUserId?: string;
  readonly turnId?: string;
  readonly sequence?: number;
  readonly kind: "turn_failed" | "session_failed";
  readonly failureCode: FailureCode;
  readonly error: IncidentErrorDetail;
  readonly occurredAt?: Date;
}

export interface SentinelConfig {
  readonly webhookUrl: string;
  readonly environment: string;
}

export function sentinelConfig(env: NodeJS.ProcessEnv = process.env): SentinelConfig | undefined {
  const webhookUrl = errorAlertWebhook(env);
  if (!webhookUrl) return undefined;
  return { webhookUrl, environment: errorAlertEnvironment(env) };
}

const label = (value: unknown): string | undefined =>
  typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/u.test(value) ? value : undefined;

/** Only a terminal runtime event proves failure. Never inspect conversation text. */
export function observeSentinelEvent(orgId: string, sessionId: string,
  event: { readonly type: string; readonly data?: unknown; readonly meta?: { readonly at?: string } },
  turn?: { readonly id: string; readonly sequence: number }
): { kind: "failed"; report: SentinelReport } | undefined {
  const sessionFailed = event.type === "session.ended";
  if ((!sessionFailed && event.type !== "turn.failed" && event.type !== "turn.settled") || typeof event.data !== "object" || event.data === null) return undefined;
  const data = event.data as { turnId?: unknown; sequence?: unknown; outcome?: unknown; cause?: unknown; code?: unknown; message?: unknown; details?: unknown; error?: unknown };
  if ((sessionFailed || event.type === "turn.settled") && data.outcome !== "failed" || isMemberStopFailureData(data)) return undefined;
  const cause = typeof data.cause === "object" && data.cause !== null ? data.cause as { turnId?: unknown } : undefined;
  const turnId = sessionFailed ? typeof cause?.turnId === "string" ? cause.turnId : turn?.id
    : typeof data.turnId === "string" ? data.turnId : undefined;
  const sequence = typeof data.sequence === "number" ? data.sequence : turnId === undefined ? undefined
    : turn?.id === turnId ? turn.sequence : turnSequenceOf(turnId);
  const validSequence = sequence !== undefined && Number.isSafeInteger(sequence) && sequence >= 0;
  if (!sessionFailed && (turnId === undefined || !validSequence)) return undefined;
  const error = typeof data.error === "object" && data.error !== null ? data.error as { code?: unknown; name?: unknown } : undefined;
  const details = typeof data.details === "object" && data.details !== null ? data.details as { name?: unknown } : undefined;
  const code = label(error?.code ?? data.code);
  const occurredAt = new Date(event.meta?.at ?? "");
  return { kind: "failed", report: {
    orgId, sessionId, ...(turnId === undefined ? {} : { turnId }), ...(validSequence ? { sequence } : {}),
    kind: sessionFailed ? "session_failed" : "turn_failed",
    failureCode: code === "MODEL_CALL_FAILED" ? "model_call_failed" : failureCode(code, sessionFailed ? "session_failed" : "turn_failed"),
    error: { code, name: label(error?.name ?? details?.name), phase: sessionFailed ? "agent.session" : "agent.turn" },
    ...(Number.isFinite(occurredAt.getTime()) ? { occurredAt } : {})
  } };
}

export async function reportFailedTurn(report: SentinelReport, config: SentinelConfig | undefined = sentinelConfig(),
  post: typeof postToSlack = postToSlack): Promise<void> {
  if (config) await post(config, report);
}

const pending = new Map<string, Set<Promise<void>>>();
const scopeKey = (orgId: string, sessionId: string) => JSON.stringify([orgId, sessionId]);

/** Keep notification work alive until the host settles the session or shuts down. */
export function startReport(orgId: string, sessionId: string, work: Promise<void>): void {
  const key = scopeKey(orgId, sessionId);
  const set = pending.get(key) ?? new Set<Promise<void>>();
  pending.set(key, set);
  const tracked = work.catch(() => { console.warn("turn-error-sentinel: notification failed"); }).finally(() => {
    set.delete(tracked);
    if (set.size === 0) pending.delete(key);
  });
  set.add(tracked);
}

export async function settleReports(orgId: string, sessionId: string, timeoutMs = 15_000): Promise<void> {
  const reports = pending.get(scopeKey(orgId, sessionId));
  if (!reports?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(reports),
    new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })
  ]);
  if (timer !== undefined) clearTimeout(timer);
}

export async function drainReports(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending.values()].flatMap(reports => [...reports]));
}
registerShutdownTask(drainReports);

export async function postToSlack(config: SentinelConfig, report: SentinelReport,
  dependencies: IncidentDependencies & { identity?: TelemetryIdentity } = {}): Promise<void> {
  await reportErrorIncident({
    kind: report.kind, orgId: report.orgId, ownerUserId: report.ownerUserId,
    sessionId: report.sessionId, turnId: report.turnId, operation: report.kind === "session_failed" ? "agent.session" : "agent.turn",
    occurrenceId: JSON.stringify([report.sessionId, report.kind === "session_failed" ? null : report.turnId, report.kind]),
    failureCode: report.failureCode, error: report.error, occurredAt: report.occurredAt
  }, dependencies.identity, {
    ...dependencies, admit: dependencies.admit ?? admitScopedProductionIncident,
    env: { ...process.env, ...dependencies.env, VERCEL_TARGET_ENV: config.environment,
      ...(config.environment === "production" ? { PUFFLE_PRODUCTION_ERROR_SLACK_WEBHOOK_URL: config.webhookUrl }
        : { PUFFLE_DEV_ERROR_SLACK_WEBHOOK_URL: config.webhookUrl }) }
  });
}
