import type { ClaudeToolDiagnostic } from "./claude-tool-diagnostics.ts";
import type { RuntimeTimingScope } from "./chat-runtime-timing.ts";
import { captureSessionEvent, sessionEventIdentity } from "./posthog-events.ts";
import { telemetryAuthForOrganization } from "./posthog-telemetry-identity.ts";
import { reportErrorIncident } from "./production-incident.ts";
import { admitScopedProductionIncident } from "./production-incident-receipts.ts";
import { startReport } from "./turn-error-sentinel.ts";

interface Dependencies {
  identity: typeof sessionEventIdentity;
  capture: typeof captureSessionEvent;
  report: typeof reportErrorIncident;
}

/** The scope comes from the verified model resolver, never an SDK message. */
const diagnosticFields = {
  inferenceId: "inference_id", phase: "phase", attemptId: "attempt_id", tool: "tool", reason: "reason",
  attempts: "attempts", rejections: "rejections", handoffs: "handoffs", unresolved: "unresolved",
  outcome: "outcome", complete: "complete", terminal: "terminal", issue: "validation_issue", schemaPath: "schema_path",
  expected: "expected", received: "received", issueCount: "issue_count", issueKinds: "issue_kinds", schemaFingerprint: "schema_fingerprint"
} satisfies Record<keyof ClaudeToolDiagnostic, string>;

function release(): string {
  const value = process.env.PUFFLE_RELEASE_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  return /^[A-Za-z0-9_.:-]{1,160}$/u.test(value) ? value : "unknown";
}

export function claudeToolObserver(scope: RuntimeTimingScope, dependencies: Partial<Dependencies> = {}): (event: ClaudeToolDiagnostic) => void {
  return event => {
    const properties: Record<string, string | number | boolean> = { provider: "linked_claude", organization_id: scope.orgId, release: release() };
    for (const [key, renamed] of Object.entries(diagnosticFields)) {
      const value = event[key as keyof ClaudeToolDiagnostic];
      if (value !== undefined) properties[renamed] = value;
    }
    for (const [key, renamed] of Object.entries({ sessionId: "session_id", turnId: "turn_id", stepIndex: "step_index" } as const)) {
      const value = scope[key as "sessionId" | "turnId" | "stepIndex"];
      if (value !== undefined) properties[renamed] = value;
    }
    let identity: ReturnType<typeof sessionEventIdentity>;
    try { identity = scope.session === undefined ? undefined : (dependencies.identity ?? sessionEventIdentity)(scope.session); } catch { /* Alerts do not require analytics. */ }
    // The same fixed metadata remains searchable in the log drain when analytics is disabled.
    console.info(JSON.stringify({ event: "model_tool_diagnostic", ...properties }));
    if (identity) {
      try { (dependencies.capture ?? captureSessionEvent)(identity, "model_tool_diagnostic", properties); } catch { /* Keep alert admission independent. */ }
    }
    if (event.phase !== "finished" || !event.complete || !event.terminal || !event.unresolved || !scope.sessionId || !scope.turnId) return;
    const auth = scope.session === undefined ? undefined : telemetryAuthForOrganization(scope.orgId,
      scope.session.auth.current, scope.session.auth.initiator);
    startReport(scope.orgId, scope.sessionId, (dependencies.report ?? reportErrorIncident)({
      kind: "reply_error", operation: "agent.turn", orgId: scope.orgId,
      ownerUserId: auth?.principalType === "user" ? auth.principalId : undefined,
      sessionId: scope.sessionId, turnId: scope.turnId,
      occurrenceId: JSON.stringify([scope.sessionId, scope.turnId, "claude_tool_rejected"]),
      failureCode: "claude_tool_rejected", error: { code: event.reason, phase: "claude.tool_bridge" }
    }, identity, { admit: admitScopedProductionIncident }).then(() => undefined));
  };
}
