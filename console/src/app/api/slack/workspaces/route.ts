import { listBindings, releaseChannel } from "@puffle/memory";
import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";

/** Disconnect one Slack workspace owned by the signed-in Puffle organization. */
export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId) => {
    const body = (await request.json().catch(() => ({}))) as { workspaceId?: unknown };
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (workspaceId === "") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }

    const owned = (await listBindings(orgId)).some(
      (binding) => binding.channel === "slack" && binding.externalId === workspaceId.toLowerCase()
    );
    if (!owned) {
      return NextResponse.json({ ok: false, error: "workspace_not_found" }, { status: 404 });
    }

    await releaseChannel("slack", workspaceId, orgId);
    return NextResponse.json({ ok: true });
  }, "/api/slack/workspaces");
}
