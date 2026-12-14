import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { listNativeSlackChannels } from "@/lib/server/slack-channels";

export async function GET(request: Request) {
  return withConsoleOrg(async orgId => {
    const workspaceId = new URL(request.url).searchParams.get("workspace")?.trim() ?? "";
    if (!workspaceId) {
      return NextResponse.json({ ok: false, error: "workspace_required" }, { status: 400 });
    }
    const result = await listNativeSlackChannels(orgId, workspaceId);
    if (!result.ok) {
      const status = result.code === "slack_not_connected" || result.code === "slack_workspace_not_connected"
        ? 404
        : 502;
      return NextResponse.json({ ok: false, error: result.code, message: result.message }, { status });
    }
    return NextResponse.json(result);
  }, "/api/slack/channels");
}
