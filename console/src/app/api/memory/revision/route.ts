import { NextResponse } from "next/server";

import { withConsoleOrg } from "@/lib/server/console";
import { memoryBrowser, validMemoryPath } from "@/lib/server/memory-browser";

/** The content of one earlier revision of a note. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const params = new URL(request.url).searchParams;
    const path = params.get("path");
    const revision = Number(params.get("revision"));
    if (!validMemoryPath(path) || !Number.isInteger(revision) || revision < 1) {
      return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
    }
    const content = await (await memoryBrowser(orgId, caller.userId)).readRevision(path, revision);
    if (content === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    return NextResponse.json({ ok: true, content });
  }, "/api/memory/revision");
}
