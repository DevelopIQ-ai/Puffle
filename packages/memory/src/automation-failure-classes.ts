export type AutomationFailureClass =
  /** The environment misbehaved. The same work can succeed unchanged. */
  | "transient"
  /** The turn produced output the contract rejects. A further turn can fix it. */
  | "result_format"
  /** The job itself failed. Retrying is worth a bounded number of attempts. */
  | "task_failed"
  /** A write happened whose outcome no available read can prove. */
  | "unverifiable"
  /** Execution retains an uncertain operation. Reads and safe recovery remain available. */
  | "operation_unresolved"
  /** Only a person can clear this: expired auth, lost membership, missing input. */
  | "needs_owner"
  /** Deliberately stopped, or the definition is gone. Not the agent's failure. */
  | "cancelled";

const AUTOMATION_FAILURE_CLASSES: Record<string, AutomationFailureClass> = {
  model_unavailable: "transient",
  automation_turn_failed: "transient",
  automation_session_failed: "transient",
  automation_session_completed_without_output: "transient",
  automation_delivery_stale: "transient",
  destination_delivery_failed: "transient",
  automation_result_invalid: "result_format",
  automation_empty_delivery: "result_format",
  automation_action_failed: "task_failed",
  automation_action_retry_required: "transient",
  automation_operation_unresolved: "operation_unresolved",
  automation_dependency_failed: "needs_owner",
  // A run that reported what blocked it: nothing in Puffle failed, and the
  // owner clears it by connecting the service, supplying the input, or fixing
  // the source the task reads.
  automation_missing_connection: "needs_owner",
  automation_missing_input: "needs_owner",
  automation_source_unavailable: "needs_owner",
  billing_paused: "needs_owner",
  tenant_suspended: "needs_owner",
  codex_unavailable: "needs_owner",
  claude_unavailable: "needs_owner",
  byok_unavailable: "needs_owner",
  automation_action_verification_required: "unverifiable",
  input_requested: "needs_owner",
  input_wait_expired: "needs_owner",
  access_wait_expired: "needs_owner",
  authorization_required: "needs_owner",
  browser_sign_in_required: "needs_owner",
  browser_login_removed: "needs_owner",
  browser_reuse_unsupported: "needs_owner",
  browser_egress_unavailable: "needs_owner",
  automation_owner_membership_revoked: "needs_owner",
  destination_adapter_unavailable: "needs_owner",
  /** A destination the owner must connect, choose an account for, or allow to send. */
  destination_needs_owner: "needs_owner",
  automation_cancelled: "cancelled",
  automation_definition_changed: "cancelled",
  automation_definition_deleted: "cancelled"
};

/**
 * Owner prerequisites and deliberate stops stay in the run ledger, not production alerts.
 * `claude_unavailable` also covers Claude outages and rejected tool calls, so it still alerts.
 */
export const AUTOMATION_EXPECTED_FAILURE_CODES: readonly string[] = Object.entries(AUTOMATION_FAILURE_CLASSES)
  .filter(([code, failureClass]) => failureClass === "cancelled" || failureClass === "needs_owner"
    && !["browser_egress_unavailable", "browser_reuse_unsupported", "destination_adapter_unavailable", "claude_unavailable"].includes(code))
  .map(([code]) => code);

/**
 * An unmapped code is treated as transient for failure reporting and counts.
 * Classification never pauses the agent or decides its next task action.
 */
export const automationFailureClass = (errorCode: string | null | undefined): AutomationFailureClass =>
  (errorCode === null || errorCode === undefined ? undefined : AUTOMATION_FAILURE_CLASSES[errorCode]) ?? "transient";

/** A deliberate stop is not evidence that the automation is broken. */
export const automationFailureCounts = (failureClass: AutomationFailureClass): boolean =>
  failureClass !== "cancelled" && failureClass !== "operation_unresolved";

export const AUTOMATION_NON_FAILURE_CODES: readonly string[] = Object.entries(AUTOMATION_FAILURE_CLASSES)
  .filter(([, failureClass]) => !automationFailureCounts(failureClass)).map(([code]) => code);

export type AutomationPauseReason = "needs_owner" | "consecutive_failures";
