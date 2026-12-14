import { NextResponse } from "next/server";

import { withConsoleOrg } from "@/lib/server/console";
import { memoryBrowser } from "@/lib/server/memory-browser";

/** Case-insensitive substring search over the notes this member may see, at most 50 lines. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const q = (new URL(request.url).searchParams.get("q") ?? "").trim();
    if (q.length === 0 || q.length > 400) return NextResponse.json({ ok: false, error: "invalid_query" }, { status: 400 });
    const { lines } = await (await memoryBrowser(orgId, caller.userId)).search(q, { limit: 50, transcripts: false });
    return NextResponse.json({ ok: true, lines });
  }, "/api/memory/search");
}
