import { NextResponse } from "next/server";
import { z } from "zod";
import { withConsoleOrg } from "@/lib/server/console";
import { matchAutomationDirectory } from "@/lib/server/directory-match";

const matchInput = z
  .object({ query: z.string().trim().min(3).max(500) })
  .strict();

export async function POST(request: Request) {
  return withConsoleOrg(async () => {
    const parsed = matchInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ ok: false, error: "invalid_directory_match_query" }, { status: 400 });
    }
    const match = await matchAutomationDirectory(parsed.data.query, { signal: request.signal });
    return NextResponse.json({ ok: true, ...match });
  }, "/api/agents/directory-match");
}
