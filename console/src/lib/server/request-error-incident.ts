import { createHash, randomUUID } from "node:crypto";
import { incidentErrorDetail, wasIncidentCauseReported } from "../../../../agent/lib/incident-classification";
import { incidentRoute } from "../../../../agent/lib/incident-routes";
import { reportErrorIncident } from "../../../../agent/lib/production-incident";

interface RequestErrorInfo {
  /** Resource path including the query string, e.g. /api/chats?id=1. */
  path: string;
  method: string;
  headers: Record<string, string | string[] | undefined>;
}

interface RequestErrorContext {
  routeType: string;
  routePath: string;
}

/**
 * Reports an uncaught request error as an unattributed platform incident. No
 * verified organization exists at this layer, so the incident is
 * platform-scoped; the classified error detail names the failure.
 *
 * Route handlers inside withConsoleOrg report through the per-request observer
 * and mark their error before rethrowing; those errors are skipped here.
 * Handlers outside that wrapper (for example withConsolePerson) report through
 * this hook instead.
 */
export async function reportRequestErrorIncident(
  error: unknown,
  request: RequestErrorInfo,
  context: RequestErrorContext
): Promise<void> {
  if (wasIncidentCauseReported(error)) return;
  const detail = incidentErrorDetail(error);
  const digest = error instanceof Error && "digest" in error && typeof error.digest === "string"
    ? error.digest
    : undefined;
  const requestId = typeof request.headers["x-vercel-id"] === "string" ? request.headers["x-vercel-id"] : undefined;
  // x-vercel-id identifies the request; without it each crash is its own
  // occurrence so distinct failures cannot collapse onto one receipt.
  const occurrenceId = createHash("sha256")
    .update(JSON.stringify([requestId ?? randomUUID(), request.method, context.routePath, digest ?? detail?.name ?? ""]))
    .digest("hex");
  await reportErrorIncident({
    kind: "platform_failed",
    orgId: "",
    occurrenceId,
    requestId,
    operation: "platform.runtime",
    route: incidentRoute(request.path.split("?", 1)[0]),
    failureCode: "unhandled_exception",
    error: detail
  });
}
