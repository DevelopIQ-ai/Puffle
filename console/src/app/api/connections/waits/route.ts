import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { externalConnectionWaitCards } from "@/lib/server/connections";

/**
 * Connection cards for connect calls parked in this chat, keyed by tool call.
 * A read of the verified member's own waits; nothing here starts, changes or
 * reveals a credential.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const session = request.headers.get("x-puffle-session");
    if (session === null || session.length === 0 || session.length > 512) {
      return NextResponse.json({ ok: false, error: "session_required" }, { status: 400 });
    }
    const waits = await externalConnectionWaitCards(orgId, caller, session);
    return NextResponse.json({ ok: true, waits }, { headers: { "cache-control": "no-store" } });
  }, "/api/connections/waits");
}
