import { completeFileUpload } from "../../../../../../../../agent/lib/file-upload-storage";
import { generalFileUploadError, generalFileUploadResponse, generalFileUploadScope, readGeneralFileBody } from "@/lib/general-file-attachments";
import { withConsoleOrg } from "@/lib/server/console";

interface RouteContext { readonly params: Promise<{ readonly id: string }> }

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const body = await readGeneralFileBody(request, 1);
      if (body.byteLength > 0) return generalFileUploadResponse({ ok: false, error: "invalid_attachment" }, 400);
      const { id } = await context.params;
      const uploaded = await completeFileUpload(generalFileUploadScope(orgId, caller), id);
      return generalFileUploadResponse(uploaded);
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]/complete");
}
