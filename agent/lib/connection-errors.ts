import { connectionRecoveryAdvice, type ConnectionFailure, type ConnectionFailureCode } from "./connection-recovery-policy.ts";

/** Failing to verify access is different from a verified denial. Never carry
 * the identity provider's response or credentials in this error. */
export class ExecutorDelegationUnavailable extends Error {
  constructor(readonly reason: "configuration" | "verification") {
    super("Workspace authorization could not be verified.");
    this.name = "ExecutorDelegationUnavailable";
  }
}

export type ConnectionPhase = "read" | "preflight" | "write";
export interface ConnectionErrorContext {
  phase: ConnectionPhase;
  origin?: ConnectionFailure["origin"];
}

/** Only explicit infrastructure codes permit retrying a local read. */
export function transientReadFailureCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code = "code" in cause ? cause.code : undefined;
  return typeof code === "string" && /^(?:08[0-9A-Z]{3}|40001|40P01|53[0-9]{3}|55P03|57014|57P0[123]|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)$/u.test(code)
    ? code : undefined;
}

/** Only runtime adapters construct this. Never deserialize provider error objects
 * into trusted failures, especially workspace permission denials. */
export class ConnectionOperationError extends Error {
  constructor(readonly failure: ConnectionFailure) {
    super(connectionFailureMessage(failure.code));
    this.name = "ConnectionOperationError";
  }
}

export function connectionFailure(code: ConnectionFailureCode, origin: ConnectionFailure["origin"] = "runtime"): ConnectionFailure {
  return { code, origin, retryable: code === "temporarily_unavailable" || code === "rate_limited" };
}

export function connectionFailureMessage(code: ConnectionFailureCode): string {
  const messages: Record<ConnectionFailureCode, string> = {
    definition_missing: "This service has no definition in the workspace catalog yet.",
    executor_unavailable: "Workspace connection setup is not ready. Please try again shortly; if this continues, contact support.",
    executor_capability_missing: "The Executor does not support this connection operation.",
    workspace_permission_denied: "Current workspace authorization does not permit this operation.",
    authentication_rejected: "Sign-in was rejected. No successful connection has been confirmed.",
    authorization_incomplete: "Provider authorization did not complete. Return to Puffle to start sign-in again when ready.",
    service_configuration_missing: "Puffle's connection service configuration is incomplete. The server operator needs to complete it.",
    service_authentication_failed: "Puffle could not obtain or refresh its connection-service credential. The server operator needs to restore that service login.",
    service_project_unlinked: "Puffle could not refresh its sign-in service credential because this local workspace is not linked to its Vercel project. The server operator needs to restore that project link.",
    oauth_registration_failed: "The provider could not complete automatic OAuth client registration. Check a documented API-key alternative or an approved OAuth app.",
    provider_configuration_invalid: "The provider's authentication configuration is incomplete or invalid.",
    request_rejected: "The connection request was rejected. The cause has not been confirmed yet.",
    conflict: "The connection request conflicts with an existing account, client, or definition. Inspect the saved state first.",
    temporarily_unavailable: "The connection service could not be reached for a read. A bounded retry is possible.",
    rate_limited: "The connection service rate-limited this request. Wait before retrying.",
    outcome_unknown: "The connection operation could not be confirmed and may have succeeded. Check saved state before trying again."
  };
  return messages[code];
}

/** Shared HTTP mapping for every adapter. A failed write is never treated like
 * a failed read. Provider 403 responses cannot establish workspace permissions. */
export function connectionHttpFailure(status: number, phase: ConnectionPhase, body?: unknown,
  origin: ConnectionFailure["origin"] = "executor"): ConnectionFailure {
  const value = record(body);
  const code = value.code ?? record(value.error).code;
  if (code === "catalog_registration_disabled") {
    return connectionFailure("executor_capability_missing", origin);
  }
  if (status === 429) return connectionFailure("rate_limited", origin);
  if (status >= 500 || status === 408) return connectionFailure(phase === "write" ? "outcome_unknown" : "temporarily_unavailable", origin);
  if (status === 401 || status === 403) return connectionFailure(origin === "connection_service" ? "service_authentication_failed" : "authentication_rejected", origin);
  if (status === 409) return connectionFailure("conflict", origin);
  if (code === "oauth_register_dynamic_error") return connectionFailure("oauth_registration_failed", origin);
  return connectionFailure("request_rejected", origin);
}

/** SDK recognition lives here, never in an individual connector's catch block.
 * We inspect an allowlisted local SDK error type and emit authored text only.
 * No cause, stack, provider message, URL, or credential is returned. */
/**
 * The embedded executor's tagged errors. Only the tag is inspected; a provider
 * message, URL, or credential inside the cause never reaches the caller.
 */
function v2TaggedConnectionFailure(tag: string, context: ConnectionErrorContext, reason?: unknown): ConnectionFailure {
  switch (tag) {
    case "OAuthReconnectRequired":
    case "AccountFieldsInvalid":
    case "CredentialsRequired":
    case "AuthMethodInvalid":
    case "AuthenticationUnsupported":
    case "BetterAuthApiError":
    case "OAuthError":
      return connectionFailure("authentication_rejected", context.origin);
    case "OAuthSetupFailed":
      return connectionFailure(
        reason === "registration" ? "oauth_registration_failed" : "provider_configuration_invalid",
        context.origin
      );
    case "OAuthClientUnavailable":
    case "OAuthDiscoveryFailed":
    case "OAuthProtocolFailed":
    case "CloudflareOAuthRefreshError":
    case "DeploymentFailed":
    case "DeploymentBuildFailed":
    case "AppEvaluationFailed":
    case "ApplicationValidationError":
    case "ConflictingProviderModeError":
      return connectionFailure("provider_configuration_invalid", context.origin);
    case "OAuthCompletionFailed":
      return connectionFailure("authorization_incomplete", context.origin);
    case "MissingProviderError":
    case "ProfileMissing":
    case "IntegrationMissing":
    case "ProviderNotFound":
    case "ProviderRequired":
    case "AccountRequired":
    case "AppNotFound":
      return connectionFailure("definition_missing", context.origin);
    case "AccountConnectionClosed":
    case "AccountConnectionNotFound":
    case "AccountConnectionTargetChanged":
    case "AccountNotFound":
    case "AccountSelectionInvalid":
    case "ProfileNotFound":
      return connectionFailure("request_rejected", context.origin);
    case "PermissionDenied":
    case "PermissionsError":
      return connectionFailure("workspace_permission_denied", context.origin);
    case "RateLimited":
    case "RateLimitError":
    case "ContainerRateLimitedError":
      return connectionFailure("rate_limited", context.origin);
    case "ProfileConflict":
    case "AppNameTaken":
    case "AlreadyExists":
    case "AccountWorkflowsActive":
    case "AppWorkflowsActive":
      return connectionFailure("conflict", context.origin);
    case "TransportError":
    case "GraphQLTransportError":
    case "ExecutorUnavailable":
    case "Timeout":
    case "TimeoutError":
      return connectionFailure(
        context.phase === "write" ? "outcome_unknown" : "temporarily_unavailable",
        context.origin
      );
    default:
      return connectionFailure(
        context.phase === "write" ? "outcome_unknown" : "temporarily_unavailable",
        context.origin
      );
  }
}

export function classifyConnectionError(cause: unknown, context: ConnectionErrorContext): ConnectionFailure {
  if (cause instanceof ConnectionOperationError) return cause.failure;
  if (cause instanceof ExecutorDelegationUnavailable) return connectionFailure(cause.reason === "configuration"
    ? "service_configuration_missing" : "temporarily_unavailable");
  const tag = cause !== null && typeof cause === "object" ? (cause as { _tag?: unknown })._tag : undefined;
  if (typeof tag === "string" && /^[A-Z][A-Za-z0-9]*$/u.test(tag))
    return v2TaggedConnectionFailure(tag, context, (cause as { reason?: unknown }).reason);
  if (cause instanceof Error && cause.name === "VercelOidcTokenError") {
    return connectionFailure(/(?:Unable to find project root directory|No project specified|re-linking your project)/u.test(cause.message)
      ? "service_project_unlinked" : "service_authentication_failed", "connection_service");
  }
  const value: { status?: unknown; statusCode?: unknown } = cause instanceof Error ? cause as Error & { status?: unknown; statusCode?: unknown } : {};
  const status = value.status ?? value.statusCode;
  if (typeof status === "number") return connectionHttpFailure(status, context.phase, cause, context.origin);
  return connectionFailure(context.phase === "write" ? "outcome_unknown" : "temporarily_unavailable", context.origin);
}

export function connectionFailed(failure: ConnectionFailure, message = connectionFailureMessage(failure.code)) {
  return { status: "failed" as const, message, failure, retryable: failure.retryable,
    recovery: connectionRecoveryAdvice(failure.code) };
}

/** All public account lifecycle operations, both legacy and delegated, cross
 * this boundary. Even an old adapter returning only a message receives a safe
 * classification; it cannot silently opt out of the recovery policy. */
export async function connectionOperation<T extends { status: string }>(
  operation: () => Promise<T>, context: ConnectionErrorContext
): Promise<T | ReturnType<typeof connectionFailed>> {
  try {
    const result = await operation();
    if (result.status !== "failed") return result;
    const failed = result as T & { failure?: ConnectionFailure; message?: string };
    const failure = failed.failure ?? connectionFailure(context.phase === "write" ? "outcome_unknown" : "temporarily_unavailable", context.origin);
    return { ...result, ...connectionFailed(failure, failed.message) };
  } catch (cause) {
    return connectionFailed(classifyConnectionError(cause, context));
  }
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Common console projection. Callers supply only results from runtime adapters. */
export function connectionErrorPayload(result: { status: string; message?: string; failure?: ConnectionFailure }, phase: ConnectionPhase = "write") {
  const failure = result.failure ?? connectionFailure(result.status === "not_configured" ? "executor_unavailable"
    : result.status === "rejected" || result.status === "invalid_state" ? "request_rejected"
    : phase === "read" ? "temporarily_unavailable" : "outcome_unknown");
  return { ok: false as const, error: result.message ?? connectionFailureMessage(failure.code),
    failure, recovery: connectionRecoveryAdvice(failure.code) };
}

/** The model tool and console present the same failure in their native envelopes. */
export function connectionToolFailure(code: ConnectionFailureCode, message?: string) {
  const result = connectionFailed(connectionFailure(code), message);
  return { ok: false as const, status: result.status, reason: result.message,
    failure: result.failure, recovery: result.recovery };
}
