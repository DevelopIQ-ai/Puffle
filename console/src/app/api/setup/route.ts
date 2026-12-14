import { NextResponse } from "next/server";

import { withConsoleOrg } from "@/lib/server/console";
import { setupStatus } from "@/lib/server/setup";

export async function GET() {
  return withConsoleOrg(async (_orgId, caller) =>
    NextResponse.json({ ok: true, setup: await setupStatus(caller) }), "/api/setup"
  );
}
