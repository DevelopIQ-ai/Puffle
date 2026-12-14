import { diagnosticTelemetryProject } from "./posthog-diagnostic-routing.ts";
import { postHogTelemetryConfig, type PostHogTelemetryConfig } from "./posthog-telemetry-config.ts";
import type { InstrumentationModelStartedInput } from "eve/instrumentation";
import { REPLAY_ATTRIBUTE, replaySessionId } from "./posthog-replay.ts";

export type TelemetryActorType = "human" | "channel_user" | "automation" | "service" | "system";
export type TelemetryChannel = "console" | "slack" | "automation" | "runtime" | "unknown";
export type TelemetryWorkload = "interactive" | "automation" | "chat_title" | "session_summary" | "other_background";

export interface TelemetryIdentity {
  organization: string;
  actor: string;
  userId: string;
  session: string;
  actorType: TelemetryActorType;
  channel: TelemetryChannel;
  workload: TelemetryWorkload;
  authenticator: string;
  organizationName: string;
  actorEmail?: string;
  actorName: string;
  owner?: string;
  automationId?: string;
  automationRunId?: string;
  replaySessionId?: string;
  /** Which PostHog project receives this person: customers, or the puffle team's own. */
  project: TelemetryProject;
}

export type TelemetryProject = "customer" | "team";

export type TelemetryAuth = { authenticator?: string; principalId?: string; principalType?: string; attributes?: Record<string, unknown> } | null | undefined;
const INTERNAL_EMAIL_DOMAIN = "puffle.ai";

/** Team members using the product are not customers; what they do belongs in the team project, or nowhere. */
export function internalTelemetryEmail(email: string | undefined): boolean {
  return email?.toLowerCase().split("@")[1] === INTERNAL_EMAIL_DOMAIN;
}

/** The ingestion token for the project an identity belongs to. */
export function telemetryProjectToken(config: PostHogTelemetryConfig, identity: TelemetryIdentity): string {
  if (identity.project === "team") {
    if (config.teamProjectToken === undefined) throw new Error("PostHog team identity without a team project");
    return config.teamProjectToken;
  }
  return config.projectToken;
}

const safe = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;

/** Keeps people readable while preventing one PostHog person from spanning organizations. */
export function postHogActorId(organizationId: string, principalId: string): string {
  const organization = /^[a-z0-9][a-z0-9-]{0,63}$/u.test(organizationId) ? organizationId : undefined;
  const principal = safe(principalId);
  if (!organization || !principal) throw new Error("PostHog actor identity is invalid");
  return `org:${organization}:actor:${principal}`;
}

/** Selects the current verified person or agent occurrence, retaining human attribution for delegated service work. */
export function telemetryAuthForOrganization(
  organizationId: string,
  current: TelemetryAuth,
  initiator: TelemetryAuth
): TelemetryAuth {
  if (current?.attributes?.orgId === organizationId && current.principalType === "user") return current;
  if (current?.attributes?.orgId === organizationId && current.principalType === "service" && current.authenticator === "automation") {
    const owner = safe(current.attributes.automationInferencePrincipalId);
    if (owner && initiator?.attributes?.orgId === organizationId && initiator.principalId === current.principalId
      && initiator.authenticator === "automation" && initiator.principalType === "service"
      && initiator.attributes.automationInferencePrincipalId === owner
      && current.attributes.telemetryOwnerUnknown !== "true" && initiator.attributes.telemetryOwnerUnknown !== "true") {
      // Input continuations carry the current run but omit the owner's readable profile.
      const profile = Object.fromEntries(["personEmail", "full_name", "user_name"].flatMap(key => {
        const value = safe(current.attributes?.[key]) ?? safe(initiator.attributes?.[key]);
        return value ? [[key, value]] : [];
      }));
      return { ...current, attributes: { ...current.attributes, ...profile } };
    }
    return current;
  }
  if (initiator?.attributes?.orgId === organizationId) return initiator;
  if (current?.attributes?.orgId === organizationId) return current;
  return undefined;
}

export function telemetryIdentity(config: PostHogTelemetryConfig, input: { orgId: string; sessionId: string; auth: TelemetryAuth; workload?: TelemetryWorkload }): TelemetryIdentity | undefined {
  const auth = input.auth;
  if (auth?.attributes?.telemetryOwnerUnknown === "true") return undefined;
  const authenticatedOrganization = safe(auth?.attributes?.orgId);
  if (authenticatedOrganization !== undefined && authenticatedOrganization !== input.orgId) return undefined;
  const principalId = safe(auth?.principalId);
  const authenticator = safe(auth?.authenticator) ?? "runtime";
  if (!principalId) return undefined;
  const channel: TelemetryChannel = authenticator === "clerk" || authenticator === "puffle-gateway" || authenticator === "local-dev" ? "console"
    : authenticator.startsWith("slack") ? "slack"
      : authenticator === "automation" ? "automation" : "runtime";
  const workload = input.workload ?? (channel === "automation" ? "automation" : "interactive");
  const actorType: TelemetryActorType = workload === "chat_title" || workload === "session_summary" ? "system"
    : channel === "automation" ? "automation" : auth?.principalType === "service" ? "service"
      : channel === "console" ? "human" : "channel_user";
  const ownerId = safe(auth?.attributes?.automationInferencePrincipalId);
  const attributes = auth?.attributes;
  const automationId = channel === "automation" ? safe(attributes?.automationId) : undefined;
  const automationRunId = channel === "automation" ? safe(attributes?.runId) : undefined;
  const organizationName = safe(attributes?.organizationName) ?? safe(attributes?.clerkOrganizationName) ?? safe(attributes?.clerkOrganizationSlug) ?? input.orgId;
  const actorEmail = safe(attributes?.personEmail);
  const project: TelemetryProject = internalTelemetryEmail(actorEmail) ? "team" : "customer";
  if (project === "team" && config.teamProjectToken === undefined) return undefined;
  const actorName = safe(attributes?.full_name) ?? safe(attributes?.user_name) ?? actorEmail ?? principalId;
  return {
    organization: input.orgId,
    // PostHog renders distinct_id verbatim in the AI Sessions list. Prefer a
    // verified email or name so an operator can recognize the person there.
    actor: actorEmail ?? (actorName !== principalId ? actorName : postHogActorId(input.orgId, principalId)),
    userId: principalId,
    session: input.sessionId,
    actorType, channel, workload, authenticator,
    organizationName,
    ...(actorEmail ? { actorEmail } : {}),
    actorName,
    project,
    ...(automationId ? { automationId } : {}),
    ...(automationRunId ? { automationRunId } : {}),
    ...(authenticator === "clerk" && authenticatedOrganization === input.orgId && workload === "interactive"
      ? { replaySessionId: replaySessionId(attributes?.[REPLAY_ATTRIBUTE]) } : {}),
    ...(ownerId ? { owner: postHogActorId(input.orgId, ownerId.startsWith("clerk:") ? ownerId : `clerk:${ownerId}`) } : {})
  };
}

export function telemetryRuntimeContext(identity: TelemetryIdentity, config: PostHogTelemetryConfig): { posthog_distinct_id: string; puffle: Record<string, string> } {
  return { posthog_distinct_id: identity.actor, puffle: {
    organization: identity.organization,
    actor: identity.actor,
    user_id: identity.userId,
    session: identity.session,
    project: identity.project,
    ...(identity.replaySessionId ? { replay_session: identity.replaySessionId } : {}),
    actor_type: identity.actorType,
    channel: identity.channel,
    workload: identity.workload,
    authenticator: identity.authenticator,
    organization_name: identity.organizationName,
    ...(identity.actorEmail ? { actor_email: identity.actorEmail } : {}),
    actor_name: identity.actorName,
    ...(identity.owner ? { owner: identity.owner } : {}),
    ...(identity.automationId ? { automation_id: identity.automationId } : {}),
    ...(identity.automationRunId ? { automation_run_id: identity.automationRunId } : {}),
    telemetry_schema: "v2",
    identity_version: config.identityVersion,
    release: config.release
  } };
}

/** Resolves an organization-scoped person from Eve's verified session auth. */
export function stepTelemetryRuntimeContext(
  config: PostHogTelemetryConfig,
  input: Pick<InstrumentationModelStartedInput, "session" | "run" | "turn">
): ReturnType<typeof telemetryRuntimeContext> | undefined {
  const current = input.session.auth.current;
  const initiator = input.session.auth.initiator;
  const orgId = initiator?.attributes?.orgId ?? current?.attributes?.orgId;
  if (typeof orgId !== "string") return undefined;
  const auth = telemetryAuthForOrganization(orgId, current, initiator);
  const identity = telemetryIdentity(config, {
    orgId,
    sessionId: input.session.parent?.rootSessionId ?? input.session.id,
    auth
  });
  if (!identity) return undefined;
  const context = telemetryRuntimeContext(identity, config);
  context.puffle.runtime_session = input.session.id;
  if (input.turn !== undefined) context.puffle.turn_id = input.turn.id;
  context.puffle.run_id = input.run.id;
  context.puffle.run_attempt = String(input.run.attempt);
  return context;
}

/** Metadata-only context for background model calls that still belong to one session. */
export async function backgroundTelemetryRuntimeContext(orgId: string, sessionId: string, workload: Extract<TelemetryWorkload, "chat_title" | "session_summary" | "other_background">,
  resolveProject = async () => diagnosticTelemetryProject({ orgId, sessionId })
): Promise<{ posthog_distinct_id: string; puffle: Record<string, string> } | undefined> {
  const config = postHogTelemetryConfig();
  if (!config) return undefined;
  const identity = telemetryIdentity(config, {
    orgId,
    sessionId,
    auth: { authenticator: "runtime", principalId: "puffle-background", principalType: "service" },
    workload
  });
  if (!identity) return undefined;
  if (workload === "other_background") return telemetryRuntimeContext(identity, config);
  const project = await resolveProject().catch(() => undefined);
  if (!project || (project === "team" && !config.teamProjectToken)) return undefined;
  identity.project = project;
  return telemetryRuntimeContext(identity, config);
}
