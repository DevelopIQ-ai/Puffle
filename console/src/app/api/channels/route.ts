import { NextResponse } from "next/server";
import { canManageOrgMembers, channelStatuses, withConsoleOrg } from "@/lib/server/console";

export async function GET() {
  return withConsoleOrg(async (orgId, caller) =>
    NextResponse.json({
      ok: true,
      channels: await channelStatuses(orgId, canManageOrgMembers(caller))
    }), "/api/channels"
  );
}
