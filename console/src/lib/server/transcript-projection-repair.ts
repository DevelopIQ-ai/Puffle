import {
  getTranscriptTurnBackfillStatus,
  TERMINAL_TURN_PROJECTION_VERSION,
  type TranscriptTurnBackfillStatus
} from "@puffle/memory";
import { consoleSessionBearer, sessionBearerClaims } from "./auth-session";
import { transcriptRepairDiagnostics } from "./transcript-repair-diagnostics";
import {
  EveHttpTranscriptEventSource,
  reconcileTranscriptTurnSlice,
  TranscriptBackfillSourceError,
  TRANSCRIPT_BACKFILL_LIMITS,
  type TranscriptRepairAnomalies
} from "../../../../agent/lib/transcript-turn-backfill";
import { TRANSCRIPT_HISTORY_BATCH } from "../../../../agent/lib/transcript-projection-recovery";

export type TranscriptProjectionRepairOutcome =
  | {
    readonly state: "attempted";
    readonly active: boolean;
    readonly ready: boolean;
    readonly nextEventIndex: number | null;
    readonly repairProgress: string | null;
    readonly contentRevision: string | null;
    /** Inconsistencies the batch tolerated, for the route to report. */
    readonly anomalies?: readonly TranscriptRepairAnomalies[];
  }
  | { readonly state: "unavailable"; readonly active: false; readonly nextEventIndex: null;
    readonly reason: "no_connection" | "cooldown" }
  | { readonly state: "failed" };
type Environment = Readonly<Record<string, string | undefined>>;
// Retry transient source failures within the browser's 60-second stall budget.
const REPAIR_RETRY_COOLDOWN_MS = 5_000;
const REPAIR_SOURCE_TIMEOUT_MS = 15_000;

/**
 * Source failures that cannot be fixed by retrying: the session is gone, the
 * caller can never read it, or the recorded stream is structurally broken.
 * Codes that can resolve on their own (timeouts, rate limits, 5xx, an empty
 * read while a running session is mid-write, unrecognized rejections) stay
 * retryable because the next attempt can succeed.
 */
const TERMINAL_REPAIR_SOURCE_CODES = new Set([
  "source_missing",
  "source_expired",
  "source_unauthorized",
  "source_tail_missing",
  "source_tail_invalid",
  "source_noncontiguous"
]);

/** Advances one canonical slice only after a marked new chat proves it has a stored gap. */
export async function repairTranscriptProjectionGap(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly sourceSessionId: string;
  readonly request: Request;
  readonly diagnostics?: ReturnType<typeof transcriptRepairDiagnostics>;
}, env: Environment = process.env): Promise<TranscriptProjectionRepairOutcome> {
  const diagnostics = input.diagnostics ?? transcriptRepairDiagnostics(input.chatSessionId, env);
  let started = performance.now();
  const connection = await transcriptProjectionRepairConnection(env, input.request);
  diagnostics?.record({ phase: "connection", outcome: "succeeded", durationMs: performance.now() - started });
  if (connection === null) return { state: "unavailable", active: false, nextEventIndex: null, reason: "no_connection" };
  const diagnosticTraceId = diagnostics?.traceId;
  if (diagnosticTraceId !== undefined) {
    console.info(JSON.stringify({
      event: "transcript_repair_auth_selected",
      traceId: diagnosticTraceId,
      source: authorizationBearer(input.request) === connection.bearer
        ? "incoming_clerk"
        : env.PUFFLE_GATEWAY_TOKEN?.trim() === connection.bearer ? "gateway" : "server_clerk",
      tokenLifetimeSeconds: jwtLifetimeSeconds(connection.bearer),
      hostMatchesRequest: connection.host === new URL(input.request.url).origin
    }));
  }
  started = performance.now();
  const status = await getTranscriptTurnBackfillStatus({
    orgId: input.orgId,
    environment: input.environment,
    sourceSessionId: input.sourceSessionId,
    projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
  });
  diagnostics?.record({ phase: "status_before", outcome: "succeeded", durationMs: performance.now() - started, status });
  // A stored terminal failure answers for every later read too, cooldown or
  // not: reopening the same dead source cannot produce a different verdict.
  if (transcriptProjectionRepairFailed(status)) {
    return { state: "failed" };
  }
  if (transcriptProjectionRepairCoolingDown(status, new Date())) {
    return { state: "unavailable", active: false, nextEventIndex: null, reason: "cooldown" };
  }
  const deadline = AbortSignal.timeout(TRANSCRIPT_HISTORY_BATCH.budgetMs);
  const source = new EveHttpTranscriptEventSource({
    host: connection.host,
    bearer: connection.bearer,
    orgId: input.orgId,
    requestTimeoutMs: REPAIR_SOURCE_TIMEOUT_MS,
    diagnosticTraceId,
    signal: deadline
  });
  let result: Awaited<ReturnType<typeof reconcileTranscriptTurnSlice>> | undefined;
  let progressed = false;
  const anomalies: TranscriptRepairAnomalies[] = [];
  started = performance.now();
  try {
    // A token-heavy saved turn can span hundreds of slices. Finish useful work
    // within the same bounded budget as background recovery instead of making
    // each thousand events wait for another browser request and polling delay.
    for (let slice = 0; slice < TRANSCRIPT_HISTORY_BATCH.maxSlices; slice += 1) {
      started = performance.now();
      result = await reconcileTranscriptTurnSlice({
        ...input,
        source,
        batchSignal: deadline,
        projectionVersion: TERMINAL_TURN_PROJECTION_VERSION,
        maxEvents: TRANSCRIPT_BACKFILL_LIMITS.maxEvents.maximum,
        ...(diagnostics === undefined ? {} : { onDiagnostic: diagnostics.record })
      });
      diagnostics?.record({ phase: "reconcile", outcome: "succeeded", durationMs: performance.now() - started,
        eventsRead: result.eventsRead, turnsProjected: result.turnsProjected, resultStatus: result.status });
      progressed ||= result.sourceAdvanced === true || result.eventsRead > 0 || result.turnsProjected > 0;
      if (result.anomalies !== undefined) anomalies.push(result.anomalies);
      if (result.status !== "partial" || deadline.aborted
        || (result.sourceAdvanced !== true && result.eventsRead === 0 && result.turnsProjected === 0)) break;
    }
  } catch (cause) {
    diagnostics?.record({ phase: "reconcile", outcome: "failed", durationMs: performance.now() - started });
    if (cause instanceof TranscriptBackfillSourceError
      && TERMINAL_REPAIR_SOURCE_CODES.has(cause.code)) {
      return { state: "failed" };
    }
    // Each completed slice already committed its cursor. A batch deadline
    // after progress leaves that prefix available for the next bounded batch.
    const interrupted = cause instanceof TranscriptBackfillSourceError
      ? cause.code === "source_timeout" || cause.code === "source_incomplete"
      : cause instanceof DOMException && (cause.name === "TimeoutError" || cause.name === "AbortError");
    if (!deadline.aborted || !progressed || !interrupted) throw cause;
  }
  if (result === undefined) throw new Error("transcript repair batch did not run");
  started = performance.now();
  const refreshed = await getTranscriptTurnBackfillStatus({
    orgId: input.orgId,
    environment: input.environment,
    sourceSessionId: input.sourceSessionId,
    projectionVersion: TERMINAL_TURN_PROJECTION_VERSION
  });
  diagnostics?.record({ phase: "status_after", outcome: "succeeded", durationMs: performance.now() - started, status: refreshed });
  return {
    state: "attempted",
    active: result.status === "busy",
    ready: result.status === "ready",
    nextEventIndex: result.nextEventIndex ?? null,
    repairProgress: refreshed === null
      ? null
      : `${input.sourceSessionId}:${refreshed.recoveryGeneration}:${refreshed.nextEventIndex}:${refreshed.publicationCursor}`,
    contentRevision: refreshed === null
      ? null
      : `${input.sourceSessionId}:${refreshed.recoveryGeneration}:${refreshed.publicationCursor}`,
    ...(anomalies.length === 0 ? {} : { anomalies })
  };
}

/**
 * A later ending that lost to an earlier one is appended to the chat log as
 * its own entry. Best effort: the log is display data, and a failed append
 * must never fail the repair that rebuilt the stored turns.
 */
function jwtLifetimeSeconds(token: string): number | null {
  try {
    const expiration = sessionBearerClaims(token)?.exp;
    return typeof expiration === "number" ? Math.floor(expiration - Date.now() / 1000) : null;
  } catch {
    return null;
  }
}

/** The last recorded source failure was one that retrying can never fix. */
export function transcriptProjectionRepairFailed(
  status: Pick<TranscriptTurnBackfillStatus, "readiness" | "lastErrorCode"> | null
): boolean {
  return status?.readiness === "retryable_failure"
    && status.lastErrorCode !== null
    && TERMINAL_REPAIR_SOURCE_CODES.has(status.lastErrorCode);
}

/** Prevents a broken canonical stream from being reopened on every page read. */
export function transcriptProjectionRepairCoolingDown(
  status: Pick<TranscriptTurnBackfillStatus, "readiness" | "updatedAt"> | null,
  now: Date
): boolean {
  return status?.readiness === "retryable_failure"
    && status.updatedAt.getTime() > now.getTime() - REPAIR_RETRY_COOLDOWN_MS;
}

/** Resolves only operator-controlled or platform-owned hosts before forwarding verified auth. */
export async function transcriptProjectionRepairConnection(
  env: Environment = process.env,
  request?: Request,
  freshSessionToken: () => Promise<string | null> = freshConsoleSessionToken
): Promise<{ readonly host: string; readonly bearer: string } | null> {
  const bearer = authorizationBearer(request)
    || (request === undefined ? null : await freshSessionToken())
    || env.PUFFLE_GATEWAY_TOKEN?.trim();
  if (!bearer) return null;
  const configured = env.PUFFLE_EVE_INTERNAL_URL?.trim();
  if (configured) {
    const host = safeEveHost(configured);
    return host === null ? null : { host, bearer };
  }
  const vercelHost = env.VERCEL_URL?.trim();
  if (vercelHost) {
    const host = safeEveHost(`https://${vercelHost}`);
    return host === null ? null : { host, bearer };
  }
  const port = env.PORT ?? (env.NODE_ENV === "development" ? "3000" : undefined);
  if (port === undefined || !/^\d{1,5}$/.test(port)) return null;
  const number = Number(port);
  return number < 1 || number > 65_535 ? null : { host: `http://127.0.0.1:${number}`, bearer };
}

async function freshConsoleSessionToken(): Promise<string | null> {
  return consoleSessionBearer({ expiresInSeconds: 60 });
}

function authorizationBearer(request: Request | undefined): string | null {
  if (request === undefined) return null;
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Bearer ")) {
    const bearer = authorization.slice("Bearer ".length).trim();
    if (bearer.split(".").length === 3) return bearer;
  }
  return null;
}

function safeEveHost(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.protocol === "https:") return url.origin;
    if (url.protocol !== "http:") return null;
    return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
