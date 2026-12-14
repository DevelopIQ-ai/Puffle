import { NextResponse } from "next/server";
import { fetchLinkPreview } from "@/lib/link-preview-fetch";
import { validatePublicUrl } from "@/lib/link-preview-ssrf";
import { withConsoleOrg } from "@/lib/server/console";

export const runtime = "nodejs";

export async function GET(request: Request) {
  return withConsoleOrg(async () => {
    const rawUrl = new URL(request.url).searchParams.get("url");
    if (rawUrl === null || validatePublicUrl(rawUrl) === null) {
      return NextResponse.json({ ok: false }, { status: 400 });
    }
    const preview = await fetchLinkPreview(rawUrl);
    return preview === null
      ? NextResponse.json({ ok: false }, { status: 404 })
      : NextResponse.json({ ok: true, preview });
  }, "/api/link-preview");
}
