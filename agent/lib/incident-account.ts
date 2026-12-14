import { sessionOwnerIdentity } from "@puffle/memory";
import type { consoleEventIdentity } from "./posthog-events.ts";
import { postHogTelemetryConfig } from "./posthog-telemetry-config.ts";
import type { TelemetryIdentity } from "./posthog-telemetry-identity.ts";

export interface IncidentAccount {
  orgId: string;
  sessionId: string;
  ownerUserId?: string;
  identity?: TelemetryIdentity;
}

/** A signed log supplies a lookup hint. Durable ownership supplies the account. */
export async function incidentAccount(sessionId: string, expectedOrgId: string, env: NodeJS.ProcessEnv = process.env,
  dependencies: { owner?: typeof sessionOwnerIdentity; person?: typeof consoleEventIdentity } = {}
): Promise<IncidentAccount | undefined> {
  const owner = await (dependencies.owner ?? sessionOwnerIdentity)(sessionId);
  if (!owner || owner.tenantId !== expectedOrgId) return undefined;
  const principalId = owner.principalId ?? undefined;
  let identity: TelemetryIdentity | undefined;
  if (principalId?.startsWith("clerk:") || principalId?.startsWith("user_")) {
    try {
      identity = await (dependencies.person ?? (await import("./posthog-events.ts")).consoleEventIdentity)({
        orgId: owner.tenantId, sessionId, userId: principalId.replace(/^clerk:/u, "")
      }, postHogTelemetryConfig(env));
    } catch { /* A profile outage does not erase the durable account and owner. */ }
  }
  return { orgId: owner.tenantId, sessionId, ...(principalId ? { ownerUserId: principalId } : {}),
    ...(identity?.organization === owner.tenantId && identity.actorEmail ? { identity } : {}) };
}
