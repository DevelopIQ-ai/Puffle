const AUTOMATION_ERROR_CODES = new Set([
  "access_wait_expired",
  "automation_dependency_failed",
  "automation_action_failed",
  "automation_action_verification_required",
  "automation_cancelled",
  "automation_definition_deleted",
  "automation_delivery_stale",
  "automation_empty_delivery",
  "automation_missing_connection",
  "automation_missing_input",
  "automation_owner_membership_revoked",
  "automation_result_invalid",
  "automation_session_completed_without_output",
  "automation_session_failed",
  "automation_session_stale",
  "automation_source_unavailable",
  "automation_session_start_failed",
  "automation_turn_failed",
  "automation_unclassified_failure",
  "authorization_required",
  "billing_paused",
  "byok_unavailable",
  "browser_egress_unavailable",
  "browser_login_removed",
  "browser_reuse_unsupported",
  "browser_sign_in_required",
  "connection_auth_failed",
  "codex_unavailable",
  "claude_unavailable",
  "destination_adapter_unavailable",
  "destination_delivery_failed",
  "destination_needs_owner",
  "delivery_failed",
  "input_requested",
  "input_wait_expired",
  "input_wait_handoff_expired",
  "model_unavailable",
  "operation_timeout",
  "service_unavailable",
  "slack_delivery_ambiguous",
  "slack_delivery_failed",
  "slack_rate_limited",
  "tenant_suspended",
  "tool_failed"
]);

export function automationErrorCode(value: unknown): string {
  return typeof value === "string" && AUTOMATION_ERROR_CODES.has(value)
    ? value
    : "automation_unclassified_failure";
}

/** A phase is named only when the recorded application code establishes it. */
export function automationErrorPhase(value: unknown): string {
  if (typeof value !== "string") return "automation.run";
  if (["delivery_failed", "destination_delivery_failed", "destination_needs_owner", "destination_adapter_unavailable", "automation_delivery_stale",
    "automation_empty_delivery", "slack_delivery_ambiguous", "slack_delivery_failed", "slack_rate_limited"].includes(value)) return "delivery";
  if (value === "automation_session_start_failed") return "session.start";
  if (value === "automation_turn_failed") return "agent.turn";
  if (value === "automation_result_invalid") return "result.validation";
  if (value === "automation_session_completed_without_output") return "result.capture";
  if (value === "input_wait_expired" || value === "input_wait_handoff_expired") return "input.wait";
  if (value === "access_wait_expired") return "access.wait";
  return "automation.run";
}
