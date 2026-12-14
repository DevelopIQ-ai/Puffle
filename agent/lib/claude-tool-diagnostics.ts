import { randomUUID } from "node:crypto";
import type { ClaudeToolValidationDetail, ClaudeToolValidationIssue } from "./claude-tool-validation.ts";

export type ClaudeToolRejection = "invalid_arguments" | "permission_denied" | "unexpected_tool" | "sdk_tool_error" | "handoff_missing";
export interface ClaudeToolDiagnostic {
  readonly inferenceId: string;
  readonly attemptId?: string;
  readonly tool?: string;
  readonly phase: "attempted" | "rejected" | "handed_off" | "finished";
  readonly reason?: ClaudeToolRejection;
  /** Present only for invalid_arguments: which schema rule failed, never the argument values. */
  readonly issue?: ClaudeToolValidationIssue;
  readonly schemaPath?: string;
  readonly expected?: string;
  readonly received?: string;
  readonly issueCount?: number;
  readonly issueKinds?: string;
  readonly schemaFingerprint?: string;
  readonly attempts?: number;
  readonly rejections?: number;
  readonly handoffs?: number;
  readonly unresolved?: number;
  readonly outcome?: "not_attempted" | "rejected" | "handed_off" | "incomplete";
  readonly complete?: boolean;
  readonly terminal?: boolean;
}

interface Attempt {
  id: string;
  sdkId?: string;
  tool: string;
  handedOff: boolean;
  observed: boolean;
  order: number;
  reason?: ClaudeToolRejection;
  detail?: RejectionDetail;
}

export type RejectionDetail = Partial<ClaudeToolValidationDetail> & { readonly schemaFingerprint?: string };

function detailFields(detail: RejectionDetail | undefined): RejectionDetail {
  if (!detail) return {};
  const { issue, schemaPath, expected, received, issueCount, issueKinds, schemaFingerprint } = detail;
  return Object.fromEntries(Object.entries({ issue, schemaPath, expected, received, issueCount, issueKinds, schemaFingerprint })
    .filter(([, value]) => value !== undefined)) as RejectionDetail;
}

/** SDK ids and payloads never leave this inference-local observer. */
export class ClaudeToolDiagnostics {
  private readonly inferenceId = randomUUID();
  private readonly attempts: Attempt[] = [];
  private incomplete = false;
  private uncorrelatedHandoffs = 0;
  private order = 0;

  constructor(private readonly names: ReadonlySet<string>, private readonly emit?: (event: ClaudeToolDiagnostic) => void) {}

  get rejectionReason(): ClaudeToolRejection | undefined {
    return this.latestUnresolved()?.reason;
  }

  private latestUnresolved(): Attempt | undefined {
    return this.unresolvedRejections().sort((a, b) => b.order - a.order)[0];
  }

  private get handoffs(): number {
    return this.attempts.filter(attempt => attempt.handedOff).length + this.uncorrelatedHandoffs;
  }

  private rejections(): Attempt[] {
    // endTurn after an accepted proposal can make the SDK return errors for skipped parallel calls.
    const skippedAreNormal = this.handoffs > 0;
    return this.attempts.filter(attempt => attempt.reason !== undefined && !attempt.handedOff &&
      !(skippedAreNormal && attempt.reason === "sdk_tool_error"));
  }

  /** A later handoff of the same registered tool is treated as Claude retrying that call. */
  private unresolvedRejections(): Attempt[] {
    return this.rejections().filter(attempt =>
      !this.attempts.some(later => later.tool === attempt.tool && attempt.tool !== "unregistered" && later.handedOff && later.order > attempt.order));
  }

  private publish(event: Omit<ClaudeToolDiagnostic, "inferenceId">): void {
    try { this.emit?.({ inferenceId: this.inferenceId, ...event }); } catch { /* Observation cannot change inference. */ }
  }

  attempt(sdkId: string, name: string): void {
    const tool = this.names.has(name) ? name : "unregistered";
    const attempt = this.attempts.find(attempt => attempt.sdkId === sdkId) ?? this.add(tool, sdkId);
    // An SDK error result can arrive before its assistant message; learn the real tool name then.
    if (attempt && attempt.tool === "unregistered") attempt.tool = tool;
    if (attempt && !attempt.observed) {
      // Handler receipts may arrive before the assistant message. Preserve SDK call order for repairs.
      attempt.observed = true;
      attempt.order = ++this.order;
    }
  }

  private add(tool: string, sdkId?: string): Attempt | undefined {
    if (this.attempts.length >= 256) { this.incomplete = true; return undefined; }
    const attempt = { id: randomUUID(), tool, sdkId, handedOff: false, observed: false, order: ++this.order };
    this.attempts.push(attempt);
    this.publish({ phase: "attempted", attemptId: attempt.id, tool });
    return attempt;
  }

  reject(sdkId: string, reason: ClaudeToolRejection, detail?: RejectionDetail): void {
    if (!this.attempts.some(attempt => attempt.sdkId === sdkId)) this.attempt(sdkId, "unregistered");
    const attempt = this.attempts.find(attempt => attempt.sdkId === sdkId);
    if (!attempt || attempt.handedOff || attempt.reason !== undefined) return;
    attempt.reason = reason;
    if (detail) attempt.detail = detailFields(detail);
    this.publish({ phase: "rejected", attemptId: attempt.id, tool: attempt.tool, reason, ...attempt.detail });
  }

  handedOff(sdkId: string | undefined, name: string): void {
    const tool = this.names.has(name) ? name : "unregistered";
    // Missing SDK correlation is an observation gap, never a reason to guess by tool name.
    if (!sdkId) {
      this.incomplete = true;
      this.uncorrelatedHandoffs++;
      this.publish({ phase: "handed_off", tool });
      return;
    }
    const attempt = this.attempts.find(attempt => attempt.sdkId === sdkId) ?? this.add(tool, sdkId);
    if (!attempt || attempt.handedOff) return;
    attempt.handedOff = true;
    delete attempt.reason;
    delete attempt.detail;
    this.publish({ phase: "handed_off", attemptId: attempt.id, tool });
  }

  finish(complete: boolean, terminal: boolean): ClaudeToolDiagnostic {
    const handoffs = this.handoffs;
    // endTurn can skip the other calls in a parallel batch after the first accepted proposal.
    if (complete && !this.incomplete && !handoffs) for (const attempt of this.attempts) {
      if (!attempt.handedOff && !attempt.reason && attempt.sdkId !== undefined) this.reject(attempt.sdkId, "handoff_missing");
    }
    const rejected = this.rejections();
    const unresolved = this.unresolvedRejections();
    const latest = this.latestUnresolved();
    const summary: ClaudeToolDiagnostic = { inferenceId: this.inferenceId, phase: "finished", attempts: this.attempts.length,
      rejections: rejected.length, handoffs, unresolved: unresolved.length, complete: complete && !this.incomplete, terminal,
      ...(latest?.reason === undefined ? {} : { reason: latest.reason, tool: latest.tool, ...latest.detail }),
      outcome: !complete || this.incomplete ? "incomplete" : unresolved.length ? "rejected" : handoffs ? "handed_off" : "not_attempted" };
    // Steps without attempts stay silent unless observation itself was truncated or uncorrelated.
    // A failed or cancelled step with no attempt already has its own turn failure telemetry.
    if (summary.attempts || summary.handoffs || this.incomplete) this.publish(summary);
    return summary;
  }
}
