import { getFileUpload } from "@puffle/memory";
import type { UploadedFileRange } from "../../../../../../../../agent/lib/file-upload-storage";
import { fileMediaCookie, fileMediaGrant } from "@/lib/server/file-media-grant";
import {
  generalFileReadScope,
  generalFileUploadError,
  generalFileUploadResponse,
  readGeneralFileDownload,
  readGeneralFileMediaGrant
} from "@/lib/general-file-attachments";
import { withConsoleOrg } from "@/lib/server/console";

interface RouteContext { readonly params: Promise<{ readonly id: string }> }

/** Inline playback is only offered for the containers browsers and the video tool both accept. */
const VIDEO_MEDIA_TYPES = new Set(["video/mp4", "video/webm"]);

/** Parses a single-range `bytes` header; malformed or multi-range headers read as a plain GET. */
function videoRange(request: Request): UploadedFileRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range")?.trim() ?? "");
  if (match === null || (match[1] === "" && match[2] === "")) return undefined;
  if (match[1] === "") return { suffix: Number(match[2]) };
  return { start: Number(match[1]), end: match[2] === "" ? undefined : Number(match[2]) };
}

function videoResponse(file: {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly size: number;
  readonly range: { readonly start: number; readonly end: number } | "unsatisfiable" | null;
}): Response {
  if (!VIDEO_MEDIA_TYPES.has(file.mediaType)) {
    return generalFileUploadResponse({ ok: false, error: "attachment_not_video" }, 415);
  }
  const headers = {
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "content-type": file.mediaType,
    "x-content-type-options": "nosniff"
  };
  if (file.range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: { ...headers, "content-range": `bytes */${file.size}` }
    });
  }
  if (file.range === null) {
    return new Response(Buffer.from(file.bytes), {
      status: 200,
      headers: { ...headers, "content-length": String(file.size) }
    });
  }
  return new Response(Buffer.from(file.bytes), {
    status: 206,
    headers: {
      ...headers,
      "content-length": String(file.range.end - file.range.start + 1),
      "content-range": `bytes ${file.range.start}-${file.range.end}/${file.size}`
    }
  });
}

/**
 * Serves an uploaded video inline for `<video>` playback. Range requests are
 * honored and read only the chunks they overlap so seeking does not re-read
 * the whole file. Two verified paths reach the bytes: a normal signed-in
 * caller, or the sealed media cookie this route's POST mints for
 * cookie-isolated previews whose `<video>` element cannot set headers.
 */
export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params;
  const byteRange = videoRange(request);
  const grant = fileMediaGrant(request, id);
  if (grant !== null) {
    try {
      const file = await readGeneralFileMediaGrant(grant, byteRange);
      return videoResponse(file);
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const file = await readGeneralFileDownload(orgId, caller, id, new URL(request.url).searchParams.get("sessionId"), byteRange);
      return videoResponse(file);
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, `/api/chats/files/${encodeURIComponent(id)}/preview`);
}

/**
 * Mints the route-scoped media cookie after proving caller and read scope, the
 * same check the download handoff runs. No file bytes are fetched here; the
 * grant carries only what a later GET needs to re-run the scoped read.
 */
export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const { id } = await context.params;
      const { scope, sourceSessionIds } = await generalFileReadScope(orgId, caller, new URL(request.url).searchParams.get("sessionId"));
      const file = await getFileUpload(scope, id, sourceSessionIds);
      if (file === null || file.state !== "uploaded") return generalFileUploadResponse({ ok: false, error: "attachment_not_found" }, 404);
      if (!VIDEO_MEDIA_TYPES.has(file.mediaType)) return generalFileUploadResponse({ ok: false, error: "attachment_not_video" }, 415);
      const handoff = fileMediaCookie(request, {
        attachmentId: id,
        orgId,
        environment: scope.environment,
        owner: scope.owner,
        sourceSessionIds
      });
      if (handoff === null) throw new TypeError("invalid_attachment");
      return new Response(null, { status: 204, headers: {
        "cache-control": "private, no-store", "set-cookie": handoff
      } });
    } catch (cause) {
      return generalFileUploadError(cause);
    }
  }, "/api/chats/files/[id]/preview");
}
