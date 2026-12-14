/** Model-safe outcomes shared by connection setup and its recovery controller. */
export type ConnectionFailureCode =
  | "definition_missing" | "executor_unavailable" | "executor_capability_missing"
  | "workspace_permission_denied" | "authentication_rejected" | "request_rejected"
  | "oauth_registration_failed" | "authorization_incomplete" | "service_configuration_missing" | "service_authentication_failed" | "service_project_unlinked" | "provider_configuration_invalid"
  | "conflict" | "temporarily_unavailable" | "rate_limited" | "outcome_unknown";

export interface ConnectionFailure {
  code: ConnectionFailureCode;
  origin: "runtime" | "executor" | "connection_service";
  retryable: boolean;
}

export type ConnectionOutcome = ConnectionFailureCode
  | "catalog_ambiguous"
  | "sign_in" | "needs_key" | "needs_oauth_app" | "unsupported"
  | "tools_ready" | "account_saved" | "definition_ready" | "approval_pending" | "discovery_ready" | "route_verified" | "browser_handoff" | "browser_unavailable" | "setup_restart_ready"
  | "superseded" | "abandoned";

export const BROWSER_FALLBACK_EXPLANATION_RULE =
  "Before switching from a connector to the website, tell the person in one short sentence why, using the recorded fallback reason and verified provider documentation. Use capability-focused wording, not \"I could not\" or \"I failed\". Name the actual service and the verified limitation, followed by \"so I am using its website\". When official documentation verifies the absence, say the service does not expose a supported API or MCP for this task. When that absence is not established, say \"A supported direct connection is not available here, so I am using the website\" and briefly name the known setup dependency if there is one. Then explain that you can work through the website and they can sign in in the Computer pane. Briefly repeat the reason in the sign-in handoff so the final reply stands alone. Missing workspace configuration, unsupported authentication, a failed setup, and an unavailable task operation are different from a provider having no API or MCP. Never claim the provider has no API or MCP unless official documentation establishes that; an unsuccessful search only means you did not find a supported route. If the person directly requested browser use and no connector failure is established, acknowledge that choice without inventing a failure. Keep this explanation in plain language and do not claim website access creates a plugin connection.";

/** Only runtime-recorded outcomes supply the fallback reason. Provider-wide
 * capability claims require separate official evidence, never this history. */
export function browserFallbackExplanation(service: string, attempts: readonly {
  service: string; operation: string; outcome: ConnectionOutcome | null;
}[]) {
  const latest = attempts.filter(attempt => attempt.service === service
    && ["connect", "register"].includes(attempt.operation)).at(-1);
  const reasons: Partial<Record<ConnectionOutcome, string>> = {
    catalog_ambiguous: "The workspace catalog contains multiple definitions for the same connection endpoint and needs reconciliation.",
    definition_missing: "The setup attempt did not find a configured direct connection in this workspace.",
    needs_key: "The direct connection setup requested a credential in the secure form.",
    sign_in: "The direct connection setup requested provider sign-in that has not been confirmed.",
    needs_oauth_app: "The direct connection requires an app to be configured with the provider first.",
    unsupported: "The available connector does not support the sign-in method needed here.",
    executor_unavailable: "This workspace's connection service is not configured.",
    executor_capability_missing: "This workspace's connection service does not support the required setup operation.",
    authentication_rejected: "The attempted direct connection rejected authentication.",
    authorization_incomplete: "The direct connection's authorization did not complete.",
    service_configuration_missing: "Puffle's connection service is missing required configuration.",
    service_authentication_failed: "Puffle's connection service could not complete its own sign-in.",
    service_project_unlinked: "Puffle's local connection service is missing its project link.",
    provider_configuration_invalid: "The direct connection's authentication configuration is incomplete or invalid.",
    oauth_registration_failed: "The provider could not complete automatic OAuth client registration for this connection.",
    request_rejected: "The direct connection setup request was rejected.",
    temporarily_unavailable: "The connection service was temporarily unavailable during setup.",
    rate_limited: "The connection service rate-limited the setup attempt."
  };
  const reason = latest?.outcome === "outcome_unknown" && latest.operation === "register"
    ? "The connector setup could not be confirmed, so its registration will not be repeated."
    : latest?.outcome ? reasons[latest.outcome] : undefined;
  return {
    source: reason ? "recorded_setup" as const : "not_established" as const,
    code: reason ? latest!.outcome : null,
    reason: reason ?? null,
    instruction: BROWSER_FALLBACK_EXPLANATION_RULE
  };
}

export const CONNECTION_RECOVERY_LIMITS = Object.freeze({
  /** Distinct failed documentation checks before a route counts as finished. */
  failedRouteChecks: 2,
  leaseMs: 90_000
});

export interface ConnectionRecoveryAdvice {
  code: ConnectionOutcome | "budget_exhausted" | "in_progress" | "no_progress";
  nextAction: "discover" | "sign_in" | "secure_form" | "app_setup" | "retry"
    | "inspect" | "ask_admin" | "consider_browser" | "continue" | "pause";
  instruction: string;
}

/** These are authored explanations, never provider response text. */
export function connectionRecoveryAdvice(code: ConnectionRecoveryAdvice["code"]): ConnectionRecoveryAdvice {
  const advice: Record<ConnectionRecoveryAdvice["code"], [ConnectionRecoveryAdvice["nextAction"], string]> = {
    setup_restart_ready: ["continue", "The previous authentication attempt expired or was confirmed cancelled before account creation. A bounded fresh connection attempt is allowed when the person asks to continue. Do not reuse the expired link or card."],
    superseded: ["continue", "A newer connection setup attempt replaced this one. The replaced card or sign-in is no longer active; continue with the current attempt. Do not reuse the superseded link or card."],
    abandoned: ["continue", "The earlier connection setup ended unfinished and its card is no longer active. Start a fresh connection only when the person asks for one; do not reuse the old link or card."],
    definition_missing: ["discover", "This service is missing from the workspace catalog. Follow setup: research its official documentation, record route_check, then submit the verified definition as the definition field of connection_connect to register it and prepare the card in one call. Preserve the original task."],
    discovery_ready: ["discover", "Continue focused discovery using provider-owned documentation. Reuse existing definitions. Stop when one verified route is sufficient; do not repeat a search or URL that already failed."],
    route_verified: ["continue", "The route evidence was verified and recorded. Follow the saved checklist's next action; do not repeat the same research."],
    definition_ready: ["continue", "The definition was read back from Executor. Confirm it exposes the operation needed for the original task; health and usage checks alone are not enough. Reuse the existing account if one is saved, otherwise call workspace connection_connect with the returned canonical slug. Verify a safe authorized read before claiming provider access."],
    approval_pending: ["pause", "A setup operation is awaiting its existing approval. Continue that exact parked run through the normal approval flow. Do not register another definition or start another setup attempt."],
    sign_in: ["sign_in", "Provider sign-in is pending. Use the existing sign-in link, then check this connection again after the person finishes. Do not create another sign-in attempt."],
    needs_key: ["secure_form", "Use the existing secure credential card in this chat. Never request a secret in a message. After the person finishes, check the connection and continue the original task."],
    needs_oauth_app: ["discover", "The attempted route requires OAuth app configuration; this is not a requirement proven for every connection route. Inspect connection_recovery discover and check remaining official MCP and API routes before asking the person to create an app. Use attemptedRoute, when supplied, as the exact endpoint for this existing definition in route_check, with fetched official evidence. Reuse verified checks and do not retry this unchanged route. If no usable direct route remains, check connection_recovery browser for website access and explain the observed blocker. This result does not open an app-credential form in Plugins. Do not send the person there or claim a form is ready without a verified setup action they can use. An app requirement alone is not the end of recovery; complete the remaining route checks and request the browser handoff when allowed. If official documentation supports an API-key alternative on this same endpoint (read later sections of long pages with web_fetch find), record authentication api_key in route_check and have a workspace admin submit that documented template through run registration with updateExisting true. A generated remote connector with no saved account or pending sign-in gains an alternative without replacing OAuth. Then call connection_connect with authentication api_key. Never remove this definition or ask for secrets in chat."],
    unsupported: ["consider_browser", "This definition has no supported authentication flow. Check a different documented route or request a browser handoff for a suitable website task. Do not invent credentials or endpoints."],
    executor_unavailable: ["consider_browser", "This workspace has no Executor connection. Explain that setup is required, or request a browser handoff if the original task can be performed on the website."],
    executor_capability_missing: ["consider_browser", "This Executor does not support the required setup operation. Explain the compatibility problem and consider website access. This does not establish that the person lacks workspace permission."],
    workspace_permission_denied: ["ask_admin", "Current workspace authorization does not permit this operation. Stop automatic retries until access changes; waiting will not fix a permission denial. Ask the workspace administrator to check the person's Puffle membership and, for Slack requests, their approved Slack-to-Puffle account link. Do not describe this as an Executor outage or try another account, route, or browser to bypass this restriction."],
    authentication_rejected: ["inspect", "The connection service rejected authentication. Check sign-in and connection configuration. This does not establish that the person lacks workspace membership. Do not repeat the same setup unchanged."],
    authorization_incomplete: ["sign_in", "Provider authorization did not complete. Explain that no successful authorization was confirmed. Let the person decide whether to start sign-in again; never approve provider consent for them or claim a saved account."],
    service_configuration_missing: ["consider_browser", "Puffle's server-side connection service is not fully configured. Explain the server operator dependency, not a workspace membership or provider-account problem. Consider an authorized browser route only after checking browser availability. Do not repeat setup unchanged."],
    service_authentication_failed: ["consider_browser", "Puffle's connection service could not obtain or refresh its own credential. The supported authentication attempt failed. Explain that the server operator must restore that service login, not that the user needs different workspace permissions. Consider an available authorized browser route. Do not repeat the same failed refresh."],
    service_project_unlinked: ["consider_browser", "The local sign-in service could not refresh its credential because the workspace is not linked to its Vercel project. The server operator must restore the correct project link and service authentication. This is not a provider permission denial or a request for the user to create a provider app. Preserve the task and check browser availability before offering website access. Do not retry unchanged."],
    oauth_registration_failed: ["discover", "Automatic OAuth client registration failed. This does not prove the provider has no API or supports only localhost. Check official documentation for a supported API-key method on the same endpoint, including later sections of long pages read with web_fetch find such as 'API key', 'Bearer' or the endpoint URL; have a workspace admin register it with updateExisting true, then call connection_connect with authentication api_key. Generated remote connectors retain OAuth when the update is safe. Otherwise use an approved OAuth app. Do not repeat unchanged registration or ask for secrets in chat."],
    provider_configuration_invalid: ["inspect", "The provider's authentication configuration is incomplete or invalid. Inspect its documented authentication requirements before another attempt; do not invent credentials or claim a workspace permission failure. Consider an available authorized browser route for website work."],
    request_rejected: ["inspect", "The setup request was rejected. Check the documented configuration before another attempt. Do not repeat the same request unchanged."],
    conflict: ["inspect", "A definition, account, or client may already exist. Read its current state before doing anything again. Do not create another identifier to avoid the conflict."],
    catalog_ambiguous: ["consider_browser", "The catalog check found multiple definitions for the exact endpoint. No registration was attempted. Repeated tool-schema inspection cannot resolve this. Explain that the catalog needs operator reconciliation and check connection_recovery mode browser for authorized website access."],
    temporarily_unavailable: ["retry", "A read could not complete because the connection service is temporarily unavailable. A bounded retry is allowed. Keep the existing route and account."],
    rate_limited: ["retry", "The connection service rate-limited this attempt. Wait before the bounded retry; do not change the connector or account to avoid the limit."],
    outcome_unknown: ["inspect", "An earlier setup operation may have succeeded. Inspect the live account and catalog before continuing. Do not claim it succeeded or repeat the possible write. If only connector definition registration is uncertain, check connection_recovery mode browser for a website alternative; opening the website cannot duplicate a definition. Uncertain account writes still block route switching."],
    tools_ready: ["continue", "Executor exposes the selected account and requested tool schema. Continue the original task using that exact account. This verifies tool availability, not that the provider operation has succeeded. If the required operation is missing, inspect current official schemas instead of treating a health-only catalog as task-capable. An admin can submit an additive OpenAPI definition with updateExisting true, preserving existing operations, authentication, accounts and policies. Client-specific setup examples are not proof of exclusivity; consider documented MCP and API alternatives without bypassing permissions."],
    account_saved: ["continue", "The account exists in live Executor inventory. Credential entry is not pending for this saved account. Provider authentication is unchecked, not failed: discover and describe a suitable tool, then perform the authorized task or a minimal read when asked to check the connection. Use the exact saved account. Until a provider read succeeds, report only that the account is saved and access is unverified. Do not say the service is connected, authorized, or working based only on inventory or tool discovery. A successful provider response confirms access for that operation, including an empty result. Only a current provider authentication error justifies reporting rejected credentials; tool discovery alone does not. Do not request credentials again based on an earlier setup card or a failure from another account."],
    browser_handoff: ["continue", "Use this chat's browser for the original website task when authorized. Preserve the requested account and scope. For a personal connection, let the person sign in to their account; do not create a substitute account. Open and activate the provider's verified normal website, never its MCP endpoint. Let the person sign in in the Computer pane without requesting credentials in chat. Pause while they sign in; resume after they confirm, verify the account, and inspect the result. Preserve all workspace permissions and never repeat an action with an unknown outcome. Website access does not create an Executor connection."],
    browser_unavailable: ["pause", "This session's browser is unavailable. Explain the required computer setup or the user-assisted step. Do not claim that the website is open or continue retrying."],
    budget_exhausted: ["pause", "The connection recovery budget is exhausted. Stop automated setup and discovery. Explain what remains blocked and the next specific user or operator action. Preserve progress; changing a service name or route does not restart the budget."],
    in_progress: ["pause", "A setup operation is already running. Do not launch another. Wait for its result before continuing."],
    no_progress: ["consider_browser", "Several setup attempts have made no verified progress. Stop retrying connector setup. Request a browser handoff for a suitable authorized website task, or explain the specific dependency needed to proceed."]
  };
  const [nextAction, instruction] = advice[code];
  return { code, nextAction, instruction: code === "browser_handoff"
    ? `${BROWSER_FALLBACK_EXPLANATION_RULE} ${instruction}` : instruction };
}

/** The website gate asks for one verified account selection before it stops
 * deferring to a saved connection. A verified connect in this session already
 * proves the account was exercised; whether the connector covers the task is a
 * per-task question, so a verified connection cannot defer website access. */
export function connectionAccountCheckRequired(attempts: readonly {
  service: string; operation: string; outcome: ConnectionOutcome | null;
}[], service: string): boolean {
  const verifiedConnection = attempts.filter(step => step.service === service && step.operation === "connect")
    .at(-1)?.outcome;
  if (["account_saved", "tools_ready"].includes(verifiedConnection ?? "")) return false;
  const verifiedFailure = attempts.filter(step => step.service === service && step.operation === "discover")
    .at(-1)?.outcome;
  return !verifiedFailure
    || ["discovery_ready", "route_verified", "tools_ready", "account_saved"].includes(verifiedFailure);
}

export function connectionOutcome(result: {
  status: string;
  failure?: ConnectionFailure;
  retryable?: boolean;
}): ConnectionOutcome {
  if (result.failure) return result.failure.code;
  switch (result.status) {
    case "connected": return "account_saved";
    case "sign_in": case "needs_key": case "needs_oauth_app": case "unsupported": return result.status;
    case "not_configured": return "executor_unavailable";
    // An unclassified setup failure might have written externally. Never
    // infer a safe retry from arbitrary provider prose.
    default: return "outcome_unknown";
  }
}

export function outcomeMadeProgress(code: ConnectionOutcome): boolean {
  return ["sign_in", "needs_key", "needs_oauth_app", "account_saved", "definition_ready", "approval_pending", "browser_handoff", "tools_ready", "route_verified"].includes(code);
}

/** Expected transitions spend the total budget but neither add failures nor
 * erase earlier failures. Only verified progress resets the failure streak. */
export function connectionFailureStreak(previous: number, outcome: ConnectionOutcome): number {
  if (outcomeMadeProgress(outcome)) return 0;
  if (["definition_missing", "discovery_ready", "setup_restart_ready"].includes(outcome)) return previous;
  return previous + 1;
}

export function outcomeMayRetry(code: ConnectionOutcome): boolean {
  return code === "temporarily_unavailable" || code === "rate_limited" || code === "setup_restart_ready";
}

export function retryDelayMs(attempts: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, attempts - 1));
}
