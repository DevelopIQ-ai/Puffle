/**
 * Runtime adapter for @puffle/memory database diagnostics. Emits each event
 * as one structured stdout record, and annotates the currently active span
 * when one exists and is recording. It never creates a span, never changes
 * the parent span's status or lifetime, and never blocks the caller.
 */
import { trace } from "@opentelemetry/api";
import type { DatabaseDiagnosticEvent, DiagnosticSink } from "@puffle/memory";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";

function captureLockWait(event: DatabaseDiagnosticEvent): void {
  if (event.event !== "db_lock_wait" || event.orgId === undefined) return;
  const sink = diagnosticPostHogEventSink({ orgId: event.orgId, sessionId: event.sessionId ?? null });
  sink?.capture({
    distinctId: `org:${event.orgId}:database`,
    event: "db_lock_wait",
    properties: Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, typeof value === "object" ? JSON.stringify(value) : value])),
    groups: { organization: event.orgId },
    disableGeoip: true
  });
}

function emit(event: DatabaseDiagnosticEvent): void {
  let context: { traceId?: string; spanId?: string } | undefined;
  let span;
  try {
    span = trace.getActiveSpan();
    context = span?.spanContext();
  } catch {
    // Stdout remains available when tracing is absent.
  }
  try {
    console.info(JSON.stringify({
      puffle_db_diagnostic: true,
      ...event,
      ...(context && context.traceId && context.traceId !== "0".repeat(32)
        ? { trace_id: context.traceId, span_id: context.spanId }
        : {})
    }));
  } catch {
    // Diagnostics must never change request behavior.
  }
  try {
    captureLockWait(event);
  } catch {
  }
  try {
    if (span?.isRecording()) {
      span.addEvent("puffle.db_diagnostic", Object.fromEntries(
        Object.entries(event).filter(([, value]) => value !== undefined)
          .map(([key, value]) => [key, typeof value === "object" ? JSON.stringify(value) : value])
      ));
    }
  } catch {
    // A blocked tracer must not block the writer.
  }
}

export const databaseDiagnosticsSink: DiagnosticSink = { emit };
