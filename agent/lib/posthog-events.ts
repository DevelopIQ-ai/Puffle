import { isSpanContextValid, trace } from "@opentelemetry/api";
import { PostHog } from "posthog-node";
import { type PostHogTelemetryConfig, postHogTelemetryConfig } from "./posthog-telemetry-config.ts";
import {
  type TelemetryAuth,
  type TelemetryIdentity,
  type TelemetryProject,
  telemetryAuthForOrganization,
  telemetryIdentity,
  telemetryProjectToken
} from "./posthog-telemetry-identity.ts";
import { registerShutdownTask } from "./shutdown.ts";
import { clerkOrganizationAttributes, clerkUserAttributes } from "./support-access.ts";

export interface PostHogEventSink {
  capture(input: {
    distinctId: string;
    event: string;
    properties: Record<string, unknown>;
    groups?: Record<string, string>;
    disableGeoip?: boolean;
    timestamp?: Date;
    /** Stable dedupe key; PostHog drops repeated captures of the same uuid. */
    uuid?: string;
  }): void;
  /** Sends one event without batching; resolves once PostHog has accepted it. */
  captureImmediate?(input: {
    distinctId: string;
    event: string;
    properties: Record<string, unknown>;
    groups?: Record<string, string>;
    disableGeoip?: boolean;
    timestamp?: Date;
    uuid?: string;
  }): Promise<void>;
  flush(): Promise<void>;
}

const clients: Record<TelemetryProject, PostHogEventSink | undefined | null> = { customer: undefined, team: undefined };

/**
 * One product-event client per PostHog project beside the trace exporter.
 * Missing PostHog config yields `undefined`, and every caller treats that as
 * "nothing to send".
 */
export function postHogEventSink(project: TelemetryProject = "customer"): PostHogEventSink | undefined {
  const existing = clients[project];
  if (existing !== undefined) return existing ?? undefined;
  const config = postHogTelemetryConfig();
  const token = config === undefined ? undefined : project === "team" ? config.teamProjectToken : config.projectToken;
  if (config === undefined || token === undefined) {
    clients[project] = null;
    return undefined;
  }
  const posthog = new PostHog(token, { host: config.host, flushAt: 1, flushInterval: 1_000 });
  let lastExportFailureAt = 0;
  posthog.on("error", () => {
    if (Date.now() - lastExportFailureAt < 30_000) return;
    lastExportFailureAt = Date.now();
    // SDK errors may contain request data. Log only the destination class.
    console.warn("posthog_event_export_failed", { project });
  });
  registerShutdownTask(() => posthog.shutdown(5_000));
  clients[project] = posthog;
  return posthog;
}

export function setPostHogEventSinkForTests(sink: PostHogEventSink | undefined, project: TelemetryProject = "customer"): void {
  clients[project] = sink ?? null;
}

export interface SessionEventScope {
  readonly id: string;
  readonly parent?: { readonly rootSessionId?: string } | null;
  readonly auth: {
    readonly current?: TelemetryAuth;
    readonly initiator?: TelemetryAuth;
  };
}

/** The verified organization-scoped person a session's events belong to. */
export function sessionEventIdentity(
  session: SessionEventScope,
  config: PostHogTelemetryConfig | undefined = postHogTelemetryConfig()
): TelemetryIdentity | undefined {
  if (config === undefined) return undefined;
  const current = session.auth.current;
  const initiator = session.auth.initiator;
  const orgId = initiator?.attributes?.orgId ?? current?.attributes?.orgId;
  if (typeof orgId !== "string") return undefined;
  return telemetryIdentity(config, {
    orgId,
    sessionId: session.parent?.rootSessionId ?? session.id,
    auth: telemetryAuthForOrganization(orgId, current, initiator)
  });
}

const PROFILE_LOOKUP_TIMEOUT_MS = 1_500;

/** Profile enrichment is best effort: a slow or failing lookup yields no attributes. */
function bounded(lookup: Promise<Record<string, string>>, timeoutMs: number): Promise<Record<string, string>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({}), timeoutMs);
    lookup.then(
      (value) => { clearTimeout(timer); resolve(value); },
      () => { clearTimeout(timer); resolve({}); }
    );
  });
}

/**
 * The same person as seen from a verified console (Clerk) request. Carries the
 * same verified Clerk profile attributes the runtime channel attaches, so the
 * PostHog person is the one the `chat_turn` and `$ai_*` events belong to. The
 * lookups are bounded so telemetry can never hold up a user-facing response.
 */
export async function consoleEventIdentity(
  input: { orgId: string; userId: string; clerkOrgId?: string; sessionId: string },
  config: PostHogTelemetryConfig | undefined = postHogTelemetryConfig(),
  lookup: {
    user: (clerkUserId: string) => Promise<Record<string, string>>;
    organization: (clerkOrganizationId: string) => Promise<Record<string, string>>;
  } = { user: clerkUserAttributes, organization: clerkOrganizationAttributes },
  timeoutMs: number = PROFILE_LOOKUP_TIMEOUT_MS
): Promise<TelemetryIdentity | undefined> {
  if (config === undefined) return undefined;
  const [userAttributes, organizationAttributes] = await Promise.all([
    bounded(lookup.user(input.userId), timeoutMs),
    input.clerkOrgId === undefined ? Promise.resolve({}) : bounded(lookup.organization(input.clerkOrgId), timeoutMs)
  ]);
  return telemetryIdentity(config, {
    orgId: input.orgId,
    sessionId: input.sessionId,
    auth: {
      authenticator: "clerk",
      principalId: `clerk:${input.userId}`,
      principalType: "user",
      attributes: { orgId: input.orgId, ...userAttributes, ...organizationAttributes }
    }
  });
}

/** The trace running now, so a product event can be joined to its AI trace. */
export function activeAiTraceId(): string | undefined {
  try {
    const context = trace.getActiveSpan()?.spanContext();
    return context !== undefined && isSpanContextValid(context) ? context.traceId : undefined;
  } catch {
    return undefined;
  }
}

/** Sends one event as that person, inside that organization, tied to that chat. */
export function captureSessionEvent(
  identity: TelemetryIdentity,
  event: string,
  properties: Record<string, string | number | boolean>,
  sink: PostHogEventSink | undefined = postHogEventSink(identity.project)
): boolean {
  if (sink === undefined) return false;
  const traceId = properties.$ai_trace_id === undefined ? activeAiTraceId() : undefined;
  try {
    sink.capture({
      distinctId: identity.actor,
      event,
      properties: {
        ...properties,
        ...(traceId === undefined ? {} : { $ai_trace_id: traceId }),
        $ai_session_id: identity.session,
        ...(identity.replaySessionId ? { $session_id: identity.replaySessionId } : {}),
        chat_id: identity.session,
        puffle_organization_id: identity.organization,
        puffle_user_id: identity.userId,
        puffle_channel: identity.channel,
        puffle_actor_type: identity.actorType
      },
      groups: { organization: identity.organization },
      disableGeoip: true
    });
    return true;
  } catch {
    // A metric must never cost the turn it measures.
    return false;
  }
}
