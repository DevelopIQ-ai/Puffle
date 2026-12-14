import { getFileUpload } from "@puffle/memory";
import { generalFileUploadError, generalFileUploadResponse, generalFileReadScope, readGeneralFileDownload } from "@/lib/general-file-attachments";
import { fileDownloadCookie } from "@/lib/file-download-auth";
import { withConsoleOrg } from "@/lib/server/console";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  const response = await withConsoleOrg(async (orgId, caller) => {
    try {
      const file = await readGeneralFileDownload(orgId, caller, id, new URL(request.url).searchParams.get("sessionId"));
      const fallback = file.filename.replace(/[^\w.-]+/g, "_").slice(0, 120) || "attachment";
      return new Response(Buffer.from(file.bytes), {
        headers: {
          "cache-control": "private, no-store",
          "content-disposition": `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(file.filename)}`,
          "content-length": String(file.bytes.byteLength),
          "content-type": "application/octet-stream",
          "x-content-type-options": "nosniff"
        }
      });
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, `/api/chats/files/${encodeURIComponent(id)}/download`);
  const expiredCookie = fileDownloadCookie(request, id);
  if (expiredCookie !== null) response.headers.append("set-cookie", expiredCookie);
  return response;
}

/** Authorize the native handoff without fetching or returning the file body. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const { id } = await context.params;
      const { scope, sourceSessionIds } = await generalFileReadScope(orgId, caller, new URL(request.url).searchParams.get("sessionId"));
      const file = await getFileUpload(scope, id, sourceSessionIds);
      if (file === null || file.state !== "uploaded") return generalFileUploadResponse({ ok: false, error: "attachment_not_found" }, 404);
      const handoff = fileDownloadCookie(request, id, true);
      if (handoff === null) throw new TypeError("invalid_attachment");
      return new Response(null, { status: 204, headers: {
        "cache-control": "private, no-store", "set-cookie": handoff
      } });
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]/download");
}
