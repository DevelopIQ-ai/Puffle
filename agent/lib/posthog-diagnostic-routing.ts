import * as memory from "@puffle/memory";
import { postHogEventSink, type PostHogEventSink } from "./posthog-events.ts";
import { postHogTelemetryConfig } from "./posthog-telemetry-config.ts";
import { internalTelemetryEmail, type TelemetryProject } from "./posthog-telemetry-identity.ts";
import { clerkUserAttributes } from "./support-access.ts";
import { registerShutdownTask } from "./shutdown.ts";

export interface DiagnosticScope {
  orgId: string;
  /** Already verified member or durable definition owner, never a model argument. */
  memberId?: string;
  sessionId?: string | null;
  automationId?: string;
}

const pending = new Set<Promise<void>>();
const profiles = new Map<string, { expires: number; project: Promise<TelemetryProject | undefined> }>();

async function boundedLookup<T>(lookup: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([lookup.catch(() => undefined), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), 1_500);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

async function memberProject(memberId: string): Promise<TelemetryProject | undefined> {
  const userId = memberId.replace(/^clerk:/u, "");
  const cached = profiles.get(userId);
  if (cached && cached.expires > Date.now()) return cached.project;
  const project = boundedLookup(
    clerkUserAttributes(userId).then(attributes => {
      const email = attributes.personEmail;
      return typeof email === "string" ? internalTelemetryEmail(email) ? "team" as const : "customer" as const : undefined;
    })
  );
  if (profiles.size >= 4_096) profiles.delete(profiles.keys().next().value!);
  profiles.set(userId, { expires: Date.now() + 60_000, project });
  return project;
}

/** Resolve user-owned diagnostics from the same verified ownership as the work. */
async function resolveDiagnosticTelemetryProject(scope: DiagnosticScope, dependencies: {
  memberProject?: typeof memberProject;
  sessionOwner?: (sessionId: string) => Promise<{ tenantId: string; principalId: string | null } | null>;
  automationOwner?: (orgId: string, automationId: string) => Promise<string | undefined>;
} = {}): Promise<TelemetryProject | undefined> {
  if (!postHogTelemetryConfig()) return undefined;
  const resolveMember = dependencies.memberProject ?? memberProject;
  if (scope.memberId) return resolveMember(scope.memberId);
  if (scope.automationId) {
    if (dependencies.automationOwner) {
      const owner = await dependencies.automationOwner(scope.orgId, scope.automationId);
      return owner ? resolveMember(owner) : undefined;
    }
    const owners = await memory.withActiveTenant(scope.orgId, tenant => memory.withTenant(tenant,
      () => memory.query<{ owner_principal_id: string }>(
        "SELECT owner_principal_id FROM automation_definitions WHERE org_id=$1 AND agent_id=$2",
        [scope.orgId, scope.automationId]
      )));
    // A missing definition is not evidence that its owner was a customer.
    return owners?.[0]?.owner_principal_id ? resolveMember(owners[0].owner_principal_id) : undefined;
  }
  if (scope.sessionId) {
    const lookup = dependencies.sessionOwner ?? memory.sessionOwnerIdentity;
    const owner = await lookup(scope.sessionId);
    if (!owner || owner.tenantId !== scope.orgId) return undefined;
    return owner.principalId ? resolveMember(owner.principalId) : undefined;
  }
  // Deployment and organization recovery counts have no person to classify.
  return "customer";
}

export function diagnosticTelemetryProject(scope: DiagnosticScope,
  dependencies: Parameters<typeof resolveDiagnosticTelemetryProject>[1] = {}
): Promise<TelemetryProject | undefined> {
  return boundedLookup(resolveDiagnosticTelemetryProject(scope, dependencies));
}

export async function flushPostHogDiagnostics(): Promise<void> {
  await Promise.all(pending);
}
registerShutdownTask(flushPostHogDiagnostics);

/** Queue lookups without holding up the user's operation; unknown owners fail closed. */
export function diagnosticPostHogEventSink(scope: DiagnosticScope): PostHogEventSink | undefined {
  if (!postHogTelemetryConfig()) return undefined;
  let project: ReturnType<typeof diagnosticTelemetryProject> | undefined;
  return {
    capture(event) {
      project ??= diagnosticTelemetryProject(scope);
      const work = project.then(async destination => {
        if (!destination) return;
        const sink = postHogEventSink(destination);
        if (!sink) return;
        sink.capture(event);
        await sink.flush();
      }).catch(() => undefined);
      pending.add(work);
      void work.finally(() => pending.delete(work));
    },
    flush: flushPostHogDiagnostics
  };
}
