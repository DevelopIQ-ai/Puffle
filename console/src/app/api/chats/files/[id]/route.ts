import { abortFileUpload, getFileUpload } from "@puffle/memory";
import { generalFileUploadError, generalFileUploadResponse, generalFileUploadScope, generalFileReadScope } from "@/lib/general-file-attachments";
import { withConsoleOrg } from "@/lib/server/console";

interface RouteContext { readonly params: Promise<{ readonly id: string }> }

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const { id } = await context.params;
      const { scope, sourceSessionIds } = await generalFileReadScope(orgId, caller, new URL(request.url).searchParams.get("sessionId"));
      const uploaded = await getFileUpload(scope, id, sourceSessionIds);
      return uploaded === null
        ? generalFileUploadResponse({ ok: false, error: "attachment_not_found" }, 404)
        : generalFileUploadResponse(uploaded);
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]");
}

export async function DELETE(_request: Request, context: RouteContext): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const { id } = await context.params;
      const scope = generalFileUploadScope(orgId, caller);
      const existing = await getFileUpload(scope, id);
      if (existing === null) return generalFileUploadResponse({ ok: false, error: "attachment_not_found" }, 404);
      if (!await abortFileUpload(scope, id)) {
        return existing.state === "deleted" ? new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
          : generalFileUploadResponse({ ok: false, error: "attachment_conflict" }, 409);
      }
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]");
}
