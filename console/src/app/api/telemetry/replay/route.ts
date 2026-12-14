import { withConsoleOrg } from "@/lib/server/console";
import { consoleEventIdentity } from "../../../../../../agent/lib/posthog-events";
import { postHogTelemetryConfig } from "../../../../../../agent/lib/posthog-telemetry-config";
import { telemetryProjectToken } from "../../../../../../agent/lib/posthog-telemetry-identity";

/** Only ingestion configuration and the server-verified telemetry identity leave here. */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const config = postHogTelemetryConfig();
    const identity = config && await consoleEventIdentity({
      orgId, userId: caller.userId, clerkOrgId: caller.clerkOrgId, sessionId: "console"
    }, config);
    return Response.json(identity && config ? {
      enabled: true,
      projectToken: telemetryProjectToken(config, identity),
      host: config.host,
      distinctId: identity.actor,
      userId: caller.userId,
      clerkOrgId: caller.clerkOrgId,
      orgId,
      organizationName: identity.organizationName
    } : { enabled: false }, { headers: { "Cache-Control": "private, no-store" } });
  }, "/api/telemetry/replay");
}
