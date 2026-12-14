import { connectionErrorPayload } from "../../../../../../../agent/lib/connection-errors";
import { canManageOrgConfig, withConsoleOrg } from "@/lib/server/console";
import { connectionRequestOrigin } from "@/lib/server/connection-origin";
import { connectExternalService } from "@/lib/server/connections";
import { readGitHubConnectionState, githubInstallUrl, githubUserInstallations, validGitHubInstallationId } from "../../../../../../../agent/lib/official-registrations";
import { GITHUB_V2_BINDING } from "../../../../../../../agent/lib/github-connection-binding.ts";
import { connectionResultDocument } from "@/lib/server/connection-result-page";
import { connectionResultScript } from "@/lib/server/connection-result-script";

/** Continue from GitHub user authorization into repository selection. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const params = new URL(request.url).searchParams;
    let personal = params.get("scope") === "personal";
    let expectedInstallationId = params.get("installation");
    const originalState = params.get("puffle_state");
    if (originalState) {
      const intent = await readGitHubConnectionState(orgId, caller.userId, originalState);
      // Every outstanding intent was minted for the embedded Executor (v2); a
      // row carrying a retired-server binding id or none at all can no longer
      // be continued and must restart from Plugins.
      if (!intent || intent.bindingId !== GITHUB_V2_BINDING) {
        return new Response("This connection link has expired. Start again from Plugins.", { status: 400 });
      }
      personal = intent.owner === "user";
      expectedInstallationId = intent.expectedInstallationId;
    }
    if (expectedInstallationId !== null && !validGitHubInstallationId(expectedInstallationId)) {
      return new Response("GitHub connection could not be continued. Return to Plugins and try again.", {
        status: 400,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }
    if (!personal && !canManageOrgConfig(caller)) {
      return new Response("Only a workspace admin can add a shared GitHub account.", { status: 403 });
    }
    if (originalState) {
      const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" };
      try {
        const installations = (await githubUserInstallations(caller.userId))
          .filter(account => expectedInstallationId === null || account.installationId === expectedInstallationId);
        if (expectedInstallationId !== null && installations.length === 0) {
          return new Response(connectionResultDocument({
            title: "GitHub account unavailable",
            message: "The original GitHub account is no longer available. Return to Puffle and check that account's access.",
            failed: true,
            script: connectionResultScript("puffle-github-connect", { state: originalState, outcome: "failed" })
          }), { status: 409, headers });
        }
        return new Response(connectionResultDocument({
          title: "Choose a GitHub account",
          message: (installations.length === 0 ? "No existing accounts are available. Install the app to continue. " : "")
            + (personal ? "This connection will be available only to you." : "This connection will be available to your workspace."),
          failed: false,
          actions: [
            ...installations.map(account => ({
              label: account.accountLabel,
              href: `/api/connections/github/callback?${new URLSearchParams({ state: originalState, installation_id: account.installationId })}`
            })),
            ...(expectedInstallationId === null ? [{ label: "Install on another account", href: githubInstallUrl(originalState) }] : [])
          ]
        }), { headers });
      } catch {
        return new Response(connectionResultDocument({
          title: "GitHub accounts could not be loaded",
          message: "Return to Puffle and try connecting GitHub again.",
          failed: true,
          script: connectionResultScript("puffle-github-connect", { state: originalState, outcome: "failed" })
        }), { status: 502, headers });
      }
    }
    const started = await connectExternalService(
      orgId,
      "github",
      personal ? { shared: false, member: caller.userId } : { shared: true },
      caller,
      connectionRequestOrigin(request),
      expectedInstallationId ?? undefined
    );
    if (started.status !== "sign_in") {
      return new Response(connectionErrorPayload(started).error, {
        status: 409,
        headers: { "content-type": "text/plain; charset=utf-8" }
      });
    }
    return Response.redirect(started.url, 303);
  }, "/api/connections/github/authorized");
}
