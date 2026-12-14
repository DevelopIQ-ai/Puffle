import { fetchPublicImage, limitedStream } from "@/lib/link-preview-fetch";
import { withConsoleOrg } from "@/lib/server/console";

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export const runtime = "nodejs";

export async function GET(request: Request) {
  return withConsoleOrg(async () => {
    const rawUrl = new URL(request.url).searchParams.get("url");
    if (rawUrl === null) return new Response(null, { status: 400 });
    try {
      const allowSvg = new URL(request.url).searchParams.get("icon") === "1";
      const { response } = await fetchPublicImage(rawUrl, { allowSvg });
      if (response.body === null) return new Response(null, { status: 502 });
      return new Response(limitedStream(response.body as unknown as ReadableStream<Uint8Array>, MAX_IMAGE_BYTES), {
        headers: {
          "cache-control": "public, max-age=86400, immutable",
          "content-security-policy": "default-src 'none'; sandbox",
          // Icons render as images, but direct navigation must never open an active document.
          ...(allowSvg ? { "content-disposition": "attachment" } : {}),
          "content-type": response.headers.get("content-type") ?? "application/octet-stream",
          "x-content-type-options": "nosniff"
        }
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  }, "/api/link-preview/image");
}
