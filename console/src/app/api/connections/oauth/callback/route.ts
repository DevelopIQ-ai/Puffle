import { connectionResultScript as publishConnectionResult } from "@/lib/server/connection-result-script";
import { connectionResultDocument } from "@/lib/server/connection-result-page";
import { pathForConsoleView } from "@/lib/console-routes";
import { classifyConnectionError, connectionFailed, connectionErrorPayload } from "../../../../../../../agent/lib/connection-errors";
import { executorOAuthState } from "../../../../../../../agent/lib/executor-oauth";
import { connectionDisplayName } from "../../../../../../../agent/lib/connection-display-name";
import { createHash } from "node:crypto";
import { withConsoleOrg } from "@/lib/server/console";
import { finishExternalOAuth, settleExternalOAuthFailure } from "@/lib/server/connections";

/**
 * Providers return to Puffle. Puffle verifies the one-time state and asks the
 * workspace executor to finish the connection through its server-only seam.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const params = new URL(request.url).searchParams;
    const providerState = params.get("state");
    if (["iss", "state", "status", "connected_account_id"].some(key => params.getAll(key).length > 1)) {
      return page("Connection failed", "This connection response is invalid. Please start again from Puffle.", true);
    }
    const finished = await finishExternalOAuth(orgId, caller, {
      state: providerState,
      code: params.get("code"),
      error: params.get("error"),
      issuer: params.get("iss"),
      ...(params.has("status") ? { composioStatus: params.get("status") } : {}),
      ...(params.has("connected_account_id") ? { connectedAccountId: params.get("connected_account_id") } : {}),
      callbackDomain: params.get("domain") ?? params.get("site")
    }).catch(cause => connectionFailed(classifyConnectionError(cause, { phase: "write" })));
    // A provider error requests cancellation; only the runtime result proves
    // it completed. Preserve uncertain writes and permission failures.
    const failureCode = finished.status === "failed" && finished.failure
        && ["authorization_incomplete", "authentication_rejected", "provider_configuration_invalid", "request_rejected"].includes(finished.failure.code)
        ? finished.failure.code as "authorization_incomplete" | "authentication_rejected" | "provider_configuration_invalid" | "request_rejected"
        : null;
    const terminal = failureCode === null ? null
      : await settleExternalOAuthFailure(orgId, caller, providerState, failureCode).catch(() => null);

    if (finished.status === "invalid_state") {
      return page(
        "Connection link expired",
        "This connection link is expired or invalid. Please start again from Puffle.",
        true,
        terminal?.integration ?? null,
        terminal?.state ?? null,
        terminal === null ? undefined : "failed"
      );
    }
    if (finished.status !== "connected") {
      const error = connectionErrorPayload(finished).error;
      // A retryable failure keeps its callback state alive for the member to
      // retry, but the opener still hears the outcome so it stops waiting.
      const pending = terminal === null && providerState !== null
        ? await executorOAuthState(orgId, caller.userId, providerState).catch(() => null)
        : null;
      const integration = terminal?.integration ?? pending?.integration ?? null;
      const broadcastState = terminal?.state
        ?? (pending !== null ? createHash("sha256").update(providerState ?? "").digest("hex") : null);
      return page(
        "Connection failed",
        error,
        true,
        integration,
        broadcastState,
        integration === null || broadcastState === null ? undefined : "failed",
        error
      );
    }
    const detail = finished.account === null
      ? `${label(finished.integration)} is now connected to this workspace.`
      : `${label(finished.integration)} is now connected as ${finished.account}.`;
    return page(`${label(finished.integration)} connected`, detail, false, finished.integration, createHash("sha256").update(providerState ?? "").digest("hex"), "connected");
  }, "/api/connections/oauth/callback");
}

function page(title: string, message: string, failed: boolean, integration: string | null = null, state: string | null = null, outcome?: "connected" | "failed", error: string | null = null): Response {
  return new Response(document(title, message, failed, integration, state, outcome, error), {
    status: failed ? 400 : 200,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function connectionResultScript(integration: string | null, state: string | null, outcome: "connected" | "failed" | undefined, error: string | null): string {
  if (integration === null || !/^[A-Za-z0-9_-]{1,64}$/u.test(integration)) return "";
  if (state === null) return "";
  if (outcome === undefined) return "";
  return publishConnectionResult("puffle-oauth-connect", { integration, state, outcome, message: error });
}

function document(title: string, message: string, failed: boolean, integration: string | null, state: string | null, outcome: "connected" | "failed" | undefined, error: string | null): string {
  return connectionResultDocument({
    title,
    message,
    failed,
    // Notify the original tab; a successful sign-in then leaves for Puffle
    // without drawing this page.
    script: connectionResultScript(integration, state, outcome, error),
    returnPath: pathForConsoleView("connections")
  });
}

function label(integration: string): string {
  return connectionDisplayName(integration) || "The service";
}
