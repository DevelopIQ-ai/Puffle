import { NextResponse } from "next/server";

import { withConsoleOrg } from "@/lib/server/console";
import { memoryNoteBrowser, validMemoryPath } from "@/lib/server/memory-browser";

/** One note as stored, plus its revision history newest first. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const path = new URL(request.url).searchParams.get("path");
    if (!validMemoryPath(path)) return NextResponse.json({ ok: false, error: "invalid_path" }, { status: 400 });
    const browser = memoryNoteBrowser(orgId, caller.userId, path);
    const [note, revisions] = browser === null ? [null, []] : await Promise.all([browser.read(path), browser.revisions(path)]);
    if (note === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    return NextResponse.json({
      ok: true,
      file: {
        path: note.path,
        content: note.content,
        description: note.frontmatter?.description ?? null,
        type: note.frontmatter?.type ?? null,
        revision: note.revision,
        updatedAt: note.updatedAt,
        revisions
      }
    });
  }, "/api/memory/file");
}
