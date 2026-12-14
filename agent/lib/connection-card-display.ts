/** Public connection metadata shared by compact history and the console renderer. */
export interface ConnectionActionDisplay {
  ok: true;
  status: "sign_in" | "needs_oauth_app" | "connected";
  service: string;
  purpose: "messaging" | "tools";
  scope: "personal" | "workspace";
  accountId?: string;
  reauthorize?: true;
  previousAccounts?: string[];
}

const ACCOUNT_ID = /^(?:org|user)\.[A-Za-z0-9_.:-]{1,256}$/;

export interface ConnectionRecoveryDisplay {
  service: string;
  scope: "personal" | "workspace";
  accountId?: string;
  code: "connection_missing" | "authentication_rejected" | "authorization_incomplete" | "account_changed";
}

/** An actionable account failure, never a permission denial or uncertain write. */
export function connectionRecoveryDisplay(value: unknown): ConnectionRecoveryDisplay | undefined {
  if (typeof value !== "object" || value === null) return;
  const recovery = (value as Record<string, unknown>).connectionRecovery;
  if (typeof recovery !== "object" || recovery === null || Array.isArray(recovery)) return;
  const data = recovery as Record<string, unknown>;
  if (typeof data.service !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(data.service)) return;
  if (data.scope !== "personal" && data.scope !== "workspace") return;
  if (!["connection_missing", "authentication_rejected", "authorization_incomplete", "account_changed"].includes(String(data.code))) return;
  if (data.accountId !== undefined && (typeof data.accountId !== "string" || !ACCOUNT_ID.test(data.accountId)
    || !data.accountId.startsWith(data.scope === "workspace" ? "org." : "user."))) return;
  if (data.accountId === undefined && data.code !== "connection_missing") return;
  return { service: data.service, scope: data.scope, code: data.code as ConnectionRecoveryDisplay["code"],
    ...(typeof data.accountId === "string" ? { accountId: data.accountId } : {}) };
}

/** A batch can need several distinct accounts; validate each public target. */
export function connectionRecoveryDisplays(value: unknown): ConnectionRecoveryDisplay[] {
  if (typeof value !== "object" || value === null) return [];
  const data = value as Record<string, unknown>;
  const candidates = [data.connectionRecovery, ...(Array.isArray(data.connectionRecoveries) ? data.connectionRecoveries.slice(0, 10) : [])];
  const unique = new Map<string, ConnectionRecoveryDisplay>();
  for (const candidate of candidates) {
    const recovery = connectionRecoveryDisplay({ connectionRecovery: candidate });
    if (recovery) unique.set(`${recovery.service}:${recovery.scope}:${recovery.accountId ?? ""}`, recovery);
  }
  return [...unique.values()];
}

/** Preserve the exact logical account selected by the failed operation. */
export function connectionRecoveryForFailure(connection: string, code: string | undefined): ConnectionRecoveryDisplay | undefined {
  const [service, owner, ...name] = connection.split(".");
  if (owner !== "org" && owner !== "user") return;
  return connectionRecoveryDisplay({ connectionRecovery: {
    service, scope: owner === "org" ? "workspace" : "personal", accountId: `${owner}.${name.join(".")}`, code
  } });
}

/**
 * A service missing from the catalog sends Puffle into its own discovery, the
 * usual first step of connecting a new service. It is progress, not a failure
 * for the person, so the transcript shows it as a settled step.
 */
export function connectionDiscoveryStep(value: unknown): { code: ConnectionDiscoveryStepCode; label: string } | undefined {
  if (typeof value !== "object" || value === null) return;
  const output = value as { ok?: unknown; code?: unknown; retry?: unknown; failure?: unknown; recovery?: { code?: unknown } };
  if (output.ok !== false || output.failure !== undefined) return;
  const code = output.retry === true ? "route_review_rejected" : output.recovery?.code ?? output.code;
  return typeof code === "string" && Object.hasOwn(DISCOVERY_STEPS, code)
    ? { code: code as ConnectionDiscoveryStepCode, label: DISCOVERY_STEPS[code as ConnectionDiscoveryStepCode] }
    : undefined;
}

// A rejected route review (marked `retry`) means Puffle's evidence did not
// hold up, such as a quote from the wrong page. Puffle corrects it and checks
// again, so the person sees a retry.
const DISCOVERY_STEPS = {
  definition_missing: "Not in the catalog yet",
  route_review_rejected: "Retrying"
} as const;
type ConnectionDiscoveryStepCode = keyof typeof DISCOVERY_STEPS;

/** Public copy never contains a provider exception or model-facing guidance. */
export function connectionProblemDisplay(value: unknown): { code: string; message: string } | undefined {
  if (typeof value !== "object" || value === null) return;
  const output = value as { ok?: unknown; code?: unknown; failure?: { code?: unknown }; recovery?: { code?: unknown } };
  if (output.ok !== false) return;
  const code = output.failure?.code ?? output.recovery?.code ?? output.code;
  const messages: Record<string, string> = {
    definition_missing: "This service is not in the workspace connection catalog yet. Puffle can look for a supported connection or use the website when authorized.",
    connection_route_unavailable: "This connection method is not configured yet. Puffle needs to check the official setup documentation.",
    documentation_read_required: "Puffle needs to read the official documentation before setting up this connection.",
    executor_unavailable: "The workspace connection service is temporarily unavailable. Try again shortly.",
    executor_capability_missing: "The workspace connection service does not support this setup method. Another supported route may be available.",
    oauth_registration_failed: "Automatic sign-in setup failed. Another supported connection option may be available.",
    request_rejected: "The connection request was rejected. The cause has not been confirmed yet.",
    authentication_rejected: "Sign-in was rejected. No successful connection has been confirmed.",
    provider_configuration_invalid: "This connector's sign-in settings need to be corrected before you can connect.",
    service_configuration_missing: "Puffle's connection service needs configuration. Contact support with the details below.",
    service_authentication_failed: "Puffle's connection service could not sign in. Contact support with the details below.",
    service_project_unlinked: "Puffle's connection service needs its project link restored. Contact support with the details below.",
    workspace_permission_denied: "Your workspace does not permit this connection. Ask your workspace admin to check access.",
    outcome_unknown: "The result is not confirmed yet. Check the saved connection before starting another attempt.",
    budget_exhausted: "Setup has paused. Continue here after the connection settings are corrected or another supported option is available.",
    no_progress: "Setup has paused because the connection is not making progress.",
    temporarily_unavailable: "The connection service is temporarily unavailable. Try again shortly.",
    rate_limited: "The connection service is busy. Wait before trying again.",
    sign_in: "Sign-in is already pending. Continue with the existing sign-in action.",
    needs_key: "A secure credential form is already available. Use that form to continue.",
    needs_oauth_app: "This sign-in option requires provider app setup.",
    in_progress: "A connection attempt is already running. Wait for its result."
  };
  return typeof code === "string" && Object.hasOwn(messages, code)
    ? { code, message: messages[code]! }
    : { code: "connection_unavailable", message: "This connection needs attention. Check its details before trying again." };
}

/** Excludes provider URLs, credentials, OAuth client fields, and model guidance. */
export function connectionActionDisplay(value: unknown): ConnectionActionDisplay | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const output = value as Record<string, unknown>;
  if (output.ok !== true || typeof output.status !== "string" || !["sign_in", "needs_oauth_app", "connected"].includes(output.status)) return undefined;
  if (typeof output.service !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(output.service)) return undefined;
  if (output.purpose !== undefined && output.purpose !== "messaging" && output.purpose !== "tools") return undefined;
  if (output.purpose === "messaging" && output.service !== "slack") return undefined;
  if (output.scope !== undefined && output.scope !== "personal" && output.scope !== "workspace") return undefined;
  const accountId = typeof output.accountId === "string" && ACCOUNT_ID.test(output.accountId) ? output.accountId : undefined;
  const previousAccounts = Array.isArray(output.previousAccounts)
    && output.previousAccounts.length <= 1_000
    && output.previousAccounts.every(id => typeof id === "string" && ACCOUNT_ID.test(id))
    ? [...new Set(output.previousAccounts as string[])]
    : undefined;
  return {
    ok: true,
    status: output.status as ConnectionActionDisplay["status"],
    service: output.service,
    purpose: output.purpose === "messaging" ? "messaging" : "tools",
    scope: output.purpose === "messaging" || output.scope === "workspace" || (output.scope === undefined && accountId?.startsWith("org.")) ? "workspace" : "personal",
    ...(accountId === undefined ? {} : { accountId }),
    ...(output.reauthorize === true && output.status === "connected" && accountId !== undefined && output.purpose !== "messaging" ? { reauthorize: true as const } : {}),
    ...(previousAccounts === undefined ? {} : { previousAccounts })
  };
}

/** Only authored failure codes and validated identity survive history projection. */
export function connectionFailureDisplay(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return;
  const output = value as Record<string, unknown>;
  const problem = connectionDiscoveryStep(output) ?? connectionProblemDisplay(output);
  if (!problem || typeof output.service !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(output.service)) return;
  return { ok: false, service: output.service,
    scope: output.scope === "workspace" ? "workspace" : "personal",
    recovery: { code: problem.code } };
}
