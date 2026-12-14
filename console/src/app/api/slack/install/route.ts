import { NextResponse } from "next/server";
import { withConsoleOrgAdmin } from "@/lib/server/console";
import { slackInstallUrl, slackOAuthConfigured } from "@/lib/server/slack-oauth";

/**
 * Starts "Add to Slack" for the signed-in organization. The workspace lands on
 * the shared organization because one slack install serves everybody in the
 * organization, and a slack workspace can only ever be bound to one puffle
 * customer. That makes it an administrator's move.
 */
export async function GET(request: Request) {
  return withConsoleOrgAdmin(async (orgId, caller) => {
    // A chat link must not silently install into a different workspace after
    // the person switches organizations in their browser. This is a guard,
    // never an authority to choose the organization.
    const expectedOrg = new URL(request.url).searchParams.get("expectedOrg");
    if (expectedOrg !== null && expectedOrg !== orgId) {
      return NextResponse.json({
        ok: false,
        error: "workspace_mismatch",
        message: "Switch to the Puffle workspace where you requested this connection, then open the link again."
      }, { status: 409 });
    }
    if (!slackOAuthConfigured()) {
      return NextResponse.json({ ok: false, error: "slack_oauth_not_configured" }, { status: 503 });
    }
    return NextResponse.redirect(slackInstallUrl(request, orgId, caller.clerkOrgId));
  }, "/api/slack/install");
}
