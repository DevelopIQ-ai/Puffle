export interface GoalOperationalFields {
  phase: string;
  orgId?: string;
  sessionId?: string;
  goalId?: string;
  turnId?: string;
  eventId?: string;
  eventType?: string;
  dispatchId?: string;
  sequence?: number | null;
  generation?: number;
  goalStateVersion?: number;
  dispatchStateVersion?: number;
  lifecycleStatus?: string;
  pauseReason?: string | null;
  evaluationStatus?: string;
  verdict?: "continue" | "complete" | "pause";
  outcome?: string;
  assistantMessagePresent?: boolean;
  toolEvidenceCount?: number;
  continuationReserved?: boolean;
  errorCode?: string;
  errorName?: string;
  errorStatus?: number;
  retryable?: boolean;
  durationMs?: number;
}

const approvedFields = [
  "phase", "orgId", "sessionId", "goalId", "turnId", "eventId", "eventType", "dispatchId", "sequence",
  "generation", "goalStateVersion", "dispatchStateVersion", "lifecycleStatus", "pauseReason", "evaluationStatus",
  "verdict", "outcome", "assistantMessagePresent", "toolEvidenceCount", "continuationReserved", "errorCode",
  "errorName", "errorStatus", "retryable", "durationMs"
] as const;

type ErrorRecord = Record<string, unknown>;

function errorRecord(error: unknown): ErrorRecord | null {
  return error !== null && typeof error === "object" ? error as ErrorRecord : null;
}

function boundedIdentifier(value: unknown, maximum = 120): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]+$/u.test(value) && value.length <= maximum ? value : undefined;
}

function errorStatus(record: ErrorRecord | null): number | undefined {
  const value = record?.statusCode;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function knownErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  switch (error.message) {
    case "completion evaluator returned invalid JSON": return "evaluator_invalid_json";
    case "completion evaluator returned an invalid result": return "evaluator_invalid_result";
    case "complete evaluator verdict requires completion evidence": return "evaluator_missing_completion_evidence";
    case "only a complete evaluator verdict may include completion evidence": return "evaluator_unexpected_completion_evidence";
    case "pause evaluator verdict must identify the required owner action": return "evaluator_invalid_pause_reason";
    case "a Goal evaluator model is required": return "evaluator_model_missing";
    default: return undefined;
  }
}

function structuredErrorCode(record: ErrorRecord | null): string | undefined {
  const direct = boundedIdentifier(record?.code);
  if (direct !== undefined) return direct;
  const data = errorRecord(record?.data);
  const dataCode = boundedIdentifier(data?.code);
  if (dataCode !== undefined) return dataCode;
  const providerError = errorRecord(data?.error);
  return boundedIdentifier(providerError?.code) ?? boundedIdentifier(providerError?.type);
}

/** Returns safe error metadata without preserving an error message, cause, or stack. */
export function goalOperationalFailure(
  input: GoalOperationalFields,
  error: unknown
): GoalOperationalFields {
  const record = errorRecord(error);
  return goalOperationalEvent({
    ...input,
    ...(structuredErrorCode(record) === undefined && knownErrorCode(error) === undefined
      ? {}
      : { errorCode: structuredErrorCode(record) ?? knownErrorCode(error) }),
    ...(error instanceof Error && boundedIdentifier(error.name) !== undefined ? { errorName: boundedIdentifier(error.name) } : {}),
    ...(errorStatus(record) === undefined ? {} : { errorStatus: errorStatus(record) }),
    ...(record?.isRetryable === true ? { retryable: true } : {})
  });
}

/** Produces a correlation-only Goal log record with a fixed allowlist of fields. */
export function goalOperationalEvent(input: GoalOperationalFields): GoalOperationalFields & { component: "goal_mode" } {
  return {
    component: "goal_mode",
    ...Object.fromEntries(
      approvedFields.flatMap(field => input[field] === undefined ? [] : [[field, input[field]]])
    )
  } as GoalOperationalFields & { component: "goal_mode" };
}

export function goalDiagnosticsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PUFFLE_GOAL_DIAGNOSTICS === "1";
}

export function logGoalOperationalEvent(input: GoalOperationalFields): void {
  if (!goalDiagnosticsEnabled()) return;
  console.info(JSON.stringify(goalOperationalEvent(input)));
}

export function logGoalOperationalFailure(input: GoalOperationalFields, error: unknown): void {
  if (!goalDiagnosticsEnabled()) return;
  console.error(JSON.stringify(goalOperationalFailure(input, error)));
}
