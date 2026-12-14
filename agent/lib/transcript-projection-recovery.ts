import {
  clearTranscriptProjectionRecovery,
  claimTranscriptProjectionRecovery,
  rescheduleTranscriptProjectionRecovery,
  sessionOwnerIdentities,
  TERMINAL_TURN_PROJECTION_VERSION,
  withActiveTenant,
  withTenant,
  type TranscriptProjectionRecoveryClaim
} from "@puffle/memory";
import {
  EveHttpTranscriptEventSource,
  reconcileTranscriptTurnSlice,
  TranscriptBackfillSourceError,
  TRANSCRIPT_BACKFILL_LIMITS,
  type TranscriptBackfillThrownError,
  type TranscriptEventSource
} from "./transcript-turn-backfill.ts";
import { eveInternalHost } from "./eve-internal-connection.ts";


const SOURCE_TIMEOUT_MS = 8_000;
const PARTIAL_RETRY_SECONDS = 60;
const ACTIVE_RETRY_SECONDS = 5 * 60;
const FAILURE_RETRY_BASE_SECONDS = 2 * 60;
const FAILURE_RETRY_MAX_SECONDS = 30 * 60;
export const TRANSCRIPT_HISTORY_BATCH = Object.freeze({ maxSlices: 128, budgetMs: 20_000 });

/** Prepares a resumed turn's missing display rows without waiting for a viewer or cron backlog. */
export async function recoverTerminalTranscriptHistory(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly chatSessionId: string;
  readonly terminalSequence?: number;
}): Promise<void> {
  const host = eveInternalHost();
  if (host === null) return;
  try {
    await withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
      const claim = await claimTranscriptProjectionRecovery({ ...input,
        projectionVersion: TERMINAL_TURN_PROJECTION_VERSION, leaseSeconds: 3 * 60 });
      if (claim === null) return;
      if (!await transcriptHistorySourceOwned(claim)) {
        await rescheduleTranscriptProjectionRecovery({ ...claim, retryAfterSeconds: 60, failed: true });
        return;
      }
      await recoverTranscriptProjectionClaim(claim, { host, catchup: true });
    }));
  } catch {
    // A saved turn must never be replayed because its derived display write
    // failed. The durable recovery marker remains for the scheduled sweep.
    console.warn("terminal transcript materialization deferred");
  }
}

type Reconcile = typeof reconcileTranscriptTurnSlice;
type Reschedule = typeof rescheduleTranscriptProjectionRecovery;
type Clear = typeof clearTranscriptProjectionRecovery;

interface RecoveryDependencies {
  readonly source?: TranscriptEventSource;
  readonly createSource?: (input: {
    readonly host: string;
    readonly bearer: string;
    readonly orgId: string;
    readonly requestTimeoutMs: number;
    readonly signal: AbortSignal;
  }) => TranscriptEventSource;
  readonly reconcile?: Reconcile;
  readonly reschedule?: Reschedule;
  readonly clear?: Clear;
  readonly warn?: (message: string, details: {
    readonly attempt: number;
    readonly retryAfterSeconds: number;
    readonly code: string;
  }) => void;
}

export async function transcriptHistorySourceOwned(
  claim: TranscriptProjectionRecoveryClaim,
  lookup = sessionOwnerIdentities
): Promise<boolean> {
  const ids = [...new Set([claim.chatSessionId, claim.sourceSessionId])];
  try {
    const owners = await lookup(ids);
    return ids.every(id => owners.some(owner => owner.sessionId === id && owner.tenantId === claim.orgId));
  } catch { return false; }
}

/** Advances one already-claimed chat and always releases or clears its marker. */
export async function recoverTranscriptProjectionClaim(
  claim: TranscriptProjectionRecoveryClaim,
  connection: { readonly host: string; readonly catchup?: boolean },
  dependencies: RecoveryDependencies = {}
): Promise<"cleared" | "deferred" | "progressed"> {
  const reschedule = dependencies.reschedule ?? rescheduleTranscriptProjectionRecovery;
  const clear = dependencies.clear ?? clearTranscriptProjectionRecovery;
  const deadline = AbortSignal.timeout(TRANSCRIPT_HISTORY_BATCH.budgetMs);
  const catchup = connection.catchup === true || claim.sourceSessionId !== claim.chatSessionId
    || claim.runStatus === "done" || claim.runStatus === "failed" || claim.runStatus === "waiting";
  // The claim's own one-claim read credential authenticates the source: it
  // admits only this source session's stream while the lease is active and
  // never the generic gateway token, which a public runtime keeps closed.
  const source = dependencies.source ?? (dependencies.createSource ?? ((input) => new EveHttpTranscriptEventSource(input)))({
    host: connection.host,
    bearer: claim.capabilityToken,
    orgId: claim.orgId,
    requestTimeoutMs: SOURCE_TIMEOUT_MS,
    signal: deadline
  });

  let progressed = false;
  try {
    let result;
    for (let slice = 0; slice < (catchup ? TRANSCRIPT_HISTORY_BATCH.maxSlices : 1); slice += 1) {
      result = await (dependencies.reconcile ?? reconcileTranscriptTurnSlice)({
        orgId: claim.orgId,
        environment: claim.environment,
        chatSessionId: claim.chatSessionId,
        sourceSessionId: claim.sourceSessionId,
        projectionVersion: claim.projectionVersion,
        source,
        batchSignal: deadline,
        maxEvents: catchup ? TRANSCRIPT_BACKFILL_LIMITS.maxEvents.maximum : TRANSCRIPT_BACKFILL_LIMITS.maxEvents.default,
        maxBytes: TRANSCRIPT_BACKFILL_LIMITS.maxBytes.default,
        leaseSeconds: 45
      });
      progressed ||= result.sourceAdvanced === true || result.eventsRead > 0 || result.turnsProjected > 0;
      if (result.status !== "partial" || deadline.aborted
        || (result.sourceAdvanced !== true && result.eventsRead === 0 && result.turnsProjected === 0)) break;
    }
    if (result === undefined) throw new Error("transcript history batch did not run");
    if (result.status === "missing_chat" || result.status === "revoked") {
      await clear(claim);
      return "cleared";
    }
    if (result.status === "partial") {
      await reschedule({ ...claim, retryAfterSeconds: PARTIAL_RETRY_SECONDS, failed: false });
      return "progressed";
    }
    if (result.status === "ready") {
      await reschedule({ ...claim,
        retryAfterSeconds: catchup ? 1 : ACTIVE_RETRY_SECONDS, failed: false });
      return "progressed";
    }
    await reschedule({ ...claim, retryAfterSeconds: PARTIAL_RETRY_SECONDS, failed: false });
    return "deferred";
  } catch (cause) {
    if (deadline.aborted && progressed) {
      await reschedule({ ...claim, retryAfterSeconds: PARTIAL_RETRY_SECONDS, failed: false });
      return "progressed";
    }
    const retryAfterSeconds = failureRetrySeconds(claim.attemptCount);
    const code = recoveryErrorCode(cause);
    (dependencies.warn ?? console.warn)("transcript recovery deferred", {
      attempt: claim.attemptCount + 1,
      retryAfterSeconds,
      code
    });
    await reschedule({
      ...claim,
      retryAfterSeconds,
      failed: true
    }).catch(() => false);
    return "deferred";
  }
}

function recoveryErrorCode(cause: unknown): string {
  if (cause instanceof TranscriptBackfillSourceError) return cause.code;
  const tagged = cause as TranscriptBackfillThrownError;
  return typeof tagged?.transcriptCode === "string" ? tagged.transcriptCode : "reconciliation_failed";
}

export function failureRetrySeconds(attemptCount: number): number {
  const exponent = Number.isSafeInteger(attemptCount) && attemptCount > 0
    ? Math.min(attemptCount, 4)
    : 0;
  return Math.min(FAILURE_RETRY_BASE_SECONDS * (2 ** exponent), FAILURE_RETRY_MAX_SECONDS);
}
