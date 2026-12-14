import { chatPermission, getReadableChatLineage, type ConsoleCaller } from "./server/console";
import { consoleEnvironment } from "../../../agent/lib/console-store";
import type { FileUploadScope } from "../../../packages/memory/src/file-uploads";
import { getTenant, withTenantDatabase } from "@puffle/memory";
import { readOriginalFileForDownload } from "../../../agent/lib/file-upload-routes";
import type { UploadedFileRange } from "../../../agent/lib/file-upload-storage";

export function generalFileUploadScope(orgId: string, caller: ConsoleCaller): FileUploadScope {
  return {
    orgId,
    environment: consoleEnvironment(),
    owner: { kind: "member", principalId: `clerk:${caller.userId}` }
  };
}

export function generalFileUploadResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "cache-control": "no-store", pragma: "no-cache", "content-type": "application/json; charset=utf-8" }
  });
}

export function generalFileUploadError(cause: unknown): Response {
  if (cause instanceof Error && "status" in cause && typeof cause.status === "number" && "code" in cause && typeof cause.code === "string") {
    return generalFileUploadResponse({ ok: false, error: cause.code }, cause.status);
  }
  if (cause instanceof TypeError) return generalFileUploadResponse({ ok: false, error: "invalid_attachment" }, 400);
  if (cause instanceof Error) {
    const code = cause.message;
    const statuses: Record<string, number> = {
      attachment_not_found: 404,
      attachment_incomplete: 409,
      attachment_conflict: 409,
      attachment_integrity_mismatch: 422,
      attachment_expired: 410,
      attachment_storage_unavailable: 503
    };
    if (statuses[code] !== undefined) return generalFileUploadResponse({ ok: false, error: code }, statuses[code]!);
  }
  return generalFileUploadResponse({ ok: false, error: "attachment_storage_unavailable" }, 503);
}

export async function readGeneralFileBody(request: Request, maximumBytes: number): Promise<Uint8Array> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        const error = new Error("attachment_too_large") as Error & { status: number; code: string };
        error.status = 413;
        error.code = "attachment_too_large";
        throw error;
      }
      chunks.push(next.value);
    }
  } catch (cause) {
    if (cause instanceof Error && "status" in cause) throw cause;
    const error = new Error("invalid_attachment") as Error & { status: number; code: string };
    error.status = 400;
    error.code = "invalid_attachment";
    throw error;
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}

/** Only verified readable chat lineage can widen an uploader's read scope. */
export async function generalFileReadScope(orgId: string, caller: ConsoleCaller, sessionId?: string | null) {
  const scope = generalFileUploadScope(orgId, caller);
  if (sessionId == null) return { scope, sourceSessionIds: [] as readonly string[] };
  const refused = () => Object.assign(new Error("attachment_not_found"), { status: 404, code: "attachment_not_found" });
  if (!/^[a-zA-Z0-9_:-]{1,128}$/.test(sessionId)) throw refused();
  const permission = await chatPermission(orgId, caller, sessionId);
  if (permission === "none" || permission === "unclaimed") throw refused();
  const chat = await getReadableChatLineage(orgId, caller, sessionId);
  if (chat === null || chat.environment === null) throw refused();
  return { scope: { ...scope, environment: chat.environment }, sourceSessionIds: [...chat.priorSessionIds, chat.sessionId] };
}

export async function readGeneralFileDownload(orgId: string, caller: ConsoleCaller, id: string, sessionId?: string | null, byteRange?: UploadedFileRange) {
  const tenant = await getTenant(orgId);
  if (tenant === null) {
    const error = new Error("attachment_storage_unavailable") as Error & { status: number; code: string };
    error.status = 503;
    error.code = "attachment_storage_unavailable";
    throw error;
  }
  return await withTenantDatabase(tenant.postgresUrl, async () => {
    const { scope, sourceSessionIds } = await generalFileReadScope(orgId, caller, sessionId);
    return await readOriginalFileForDownload(scope, id, sourceSessionIds, undefined, byteRange);
  });
}

/**
 * Reads through a sealed media grant: the POST that minted it already proved
 * caller membership and read scope, so the grant itself carries the org, its
 * tenant scope and the lineage it was authorized for.
 */
export async function readGeneralFileMediaGrant(grant: {
  readonly orgId: string;
  readonly environment: string;
  readonly owner: { readonly kind: "member" | "service"; readonly principalId: string };
  readonly sourceSessionIds: readonly string[];
  readonly attachmentId: string;
}, byteRange?: UploadedFileRange) {
  const tenant = await getTenant(grant.orgId);
  if (tenant === null) {
    const error = new Error("attachment_storage_unavailable") as Error & { status: number; code: string };
    error.status = 503;
    error.code = "attachment_storage_unavailable";
    throw error;
  }
  return await withTenantDatabase(tenant.postgresUrl, async () => await readOriginalFileForDownload(
    { orgId: grant.orgId, environment: grant.environment, owner: grant.owner },
    grant.attachmentId,
    grant.sourceSessionIds,
    undefined,
    byteRange
  ));
}
