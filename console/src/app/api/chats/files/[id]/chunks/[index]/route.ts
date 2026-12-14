import { storeFileUploadChunk } from "../../../../../../../../../agent/lib/file-upload-storage";
import { generalFileUploadError, generalFileUploadResponse, generalFileUploadScope, readGeneralFileBody } from "@/lib/general-file-attachments";
import { withConsoleOrg } from "@/lib/server/console";

interface RouteContext { readonly params: Promise<{ readonly id: string; readonly index: string }> }

export async function PUT(request: Request, context: RouteContext): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const { id, index: indexText } = await context.params;
      if (!/^\d{1,2}$/.test(indexText) || (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/octet-stream") {
        return generalFileUploadResponse({ ok: false, error: "invalid_attachment" }, 400);
      }
      if (request.headers.get("content-length") !== null && Number(request.headers.get("content-length")) > 1024 * 1024) {
        return generalFileUploadResponse({ ok: false, error: "attachment_too_large" }, 413);
      }
      const bytes = await readGeneralFileBody(request, 1024 * 1024);
      if (bytes.byteLength === 0) return generalFileUploadResponse({ ok: false, error: "invalid_attachment" }, 400);
      await storeFileUploadChunk(generalFileUploadScope(orgId, caller), id, Number(indexText), bytes);
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]/chunks/[index]");
}
