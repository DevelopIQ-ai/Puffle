import { assertPreviewNativeSlackLane, installChannel, recordSlackMemberRegistrySync, requireControlPlaneConfigured } from "@puffle/memory";
import { pathForConsoleView } from "@/lib/console-routes";
import { connectionResultDocument } from "@/lib/server/connection-result-page";
import { exchangeSlackCode, slackInstallState, slackOAuthConfigured } from "@/lib/server/slack-oauth";

const messages: Record<string, string> = {
  slack_oauth_not_configured: "Slack OAuth is not configured on this server.",
  slack_user_cancelled_authorize: "Cancelled.",
  slack_bad_state: "This install link is expired or invalid. Please request a fresh link from Puffle.",
  slack_no_code: "Slack did not return an authorization code.",
  slack_workspace_taken: "This Slack workspace is already connected to another Puffle org.",
  slack_exchange_failed: "Could not exchange the Slack authorization code. Please try again.",
};

/**
 * Finishes "Add to Slack": the workspace becomes this org's address and its bot
 * token becomes this org's credential, sealed. The org comes from the signed
 * OAuth state, not the current Clerk session, so the user can authorize in the
 * browser where they are signed in to Slack and still land the workspace on the
 * right Puffle org.
 *
 * We render a self-contained HTML response instead of redirecting back into the
 * console so the OAuth completing browser does not need to be signed in to
 * Clerk and so the tunnel/proxy URL scheme does not matter.
 */
export async function GET(request: Request) {
  if (!slackOAuthConfigured()) {
    return html("slack_oauth_not_configured");
  }
  requireControlPlaneConfigured();

  const params = new URL(request.url).searchParams;
  const denied = params.get("error");
  if (denied !== null) return html(`slack_${denied}`);

  const installState = slackInstallState(params.get("state"));
  if (installState === null) return html("slack_bad_state");
  if (installState.preview !== null && !await assertPreviewNativeSlackLane(installState.preview)) {
    return html("slack_bad_state");
  }

  const code = params.get("code");
  if (code === null) return html("slack_no_code");

  try {
    const install = await exchangeSlackCode(request, code);
    // The workspace becoming this org's and its token being stored are one
    // act: a workspace another org already answers in is not ours to hold a
    // credential for, and a claim with no token behind it is a workspace
// puffle owns and cannot speak in.
    const { claimed } = await installChannel("slack", install.teamId, installState.orgId, install.botToken, install.teamName);
    if (!claimed) return html("slack_workspace_taken");
    // Installation is durable even when directory reconciliation is delayed.
    // The schedule records its own completion or failure before any mapping can
    // become usable, so this callback never waits on Slack or Clerk pagination.
    await recordSlackMemberRegistrySync({
      tenantId: installState.orgId,
      teamId: install.teamId,
      clerkOrganizationId: installState.clerkOrgId,
      state: "pending",
      sourceVersion: Date.now()
    });
    return ok(install.teamName ?? "your Slack workspace");
  } catch {
    return html("slack_exchange_failed");
  }
}

function ok(teamName: string): Response {
  return new Response(
    connectionResultDocument({
      title: "Slack connected",
      message: `Puffle can now speak in ${teamName}.`,
      failed: false,
      returnPath: pathForConsoleView("connections")
    }),
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

function html(error: string | null): Response {
  const message = error && messages[error] ? messages[error] : "Something went wrong.";
  const failed = error !== null;
  return new Response(
    connectionResultDocument({
      title: failed ? "Connection failed" : "Slack connected",
      message,
      failed
    }),
    { status: failed ? 400 : 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}
