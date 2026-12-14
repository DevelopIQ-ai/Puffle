import { beginFileUpload } from "../../../../../../agent/lib/file-upload-storage";
import { parseFileUploadMetadata } from "../../../../../../agent/lib/file-upload-contract";
import { generalFileUploadError, generalFileUploadResponse, generalFileUploadScope, readGeneralFileBody } from "@/lib/general-file-attachments";
import { withConsoleOrg } from "@/lib/server/console";
import { uploadIdentityChanged } from "@/lib/upload-identity";

export async function POST(request: Request): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    if (uploadIdentityChanged(request, caller)) return generalFileUploadResponse({ ok: false, error: "workspace_changed" }, 409);
    const key = request.headers.get("idempotency-key") ?? "";
    if (key.length === 0 || key.length > 256) return generalFileUploadResponse({ ok: false, error: "invalid_attachment" }, 400);
    try {
      const body = await readGeneralFileBody(request, 8 * 1024);
      const metadata = parseFileUploadMetadata(JSON.parse(new TextDecoder().decode(body)));
      const uploaded = await beginFileUpload(generalFileUploadScope(orgId, caller), metadata, key);
      return generalFileUploadResponse(uploaded, 201);
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files");
}
