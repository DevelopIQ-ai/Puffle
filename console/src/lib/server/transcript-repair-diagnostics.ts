import { randomUUID } from "node:crypto";
import type { TranscriptTurnBackfillStatus } from "@puffle/memory";

type Phase = "connection" | "status_before" | "status_after" | "reconcile" | "authority_before" | "authority_after"
  | "saved_progress" | "boundary" | "capture_tail" | "claim" | "source_read" | "load_staged" | "reduce" | "stage" | "publish";

interface RepairDiagnostic {
  readonly phase: Phase;
  readonly outcome: "succeeded" | "failed";
  readonly durationMs: number;
  readonly status?: TranscriptTurnBackfillStatus | null;
  readonly complete?: boolean;
  readonly eventsRead?: number;
  readonly turnsProjected?: number;
  readonly resultStatus?: string;
  readonly sourceUpdatedAt?: string;
  readonly capturedTailIndex?: number;
  readonly nextEventIndex?: number;
  readonly recoveryGeneration?: number;
  readonly publicationCursor?: number;
}

/** Preview-only metadata. Never serialize requests, reducer state, errors or payloads. */
export function transcriptRepairDiagnostics(
  sessionId: string,
  env: Readonly<Record<string, string | undefined>> = process.env
) {
  if (env.VERCEL_ENV !== "preview") return undefined;
  const traceId = randomUUID();
  return {
    traceId,
    record(record: RepairDiagnostic) {
      try {
        const status = record.status;
        console.info(JSON.stringify({
          event: "transcript_repair_timing", traceId, sessionId,
          phase: record.phase, outcome: record.outcome, durationMs: record.durationMs,
          complete: record.complete, eventsRead: record.eventsRead, turnsProjected: record.turnsProjected,
          resultStatus: record.resultStatus, sourceUpdatedAt: record.sourceUpdatedAt,
          capturedTailIndex: record.capturedTailIndex, nextEventIndex: record.nextEventIndex,
          recoveryGeneration: record.recoveryGeneration, publicationCursor: record.publicationCursor,
          ...(status == null ? {} : {
            readiness: status.readiness, capturedTailIndex: status.capturedTailIndex,
            nextEventIndex: status.nextEventIndex, recoveryGeneration: status.recoveryGeneration,
            publicationCursor: status.publicationCursor, recoveryAlgorithm: status.recoveryAlgorithm,
            terminalTurnCount: status.terminalTurnCount, payloadBytes: status.payloadBytes,
            progressUpdatedAt: status.updatedAt.toISOString()
          })
        }));
      } catch { /* Diagnostics cannot change recovery. */ }
    }
  };
}
