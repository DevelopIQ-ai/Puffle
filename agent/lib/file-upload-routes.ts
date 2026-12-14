import { DELETE, GET, POST, PUT, type RouteDefinition } from "eve/channels";
import { assertPreviewOrganization, getTenant, withTenantDatabase } from "@puffle/memory";
import {
  abortFileUpload,
  getFileUpload,
  type FileUploadScope
} from "@puffle/memory";
import { verifySession } from "./auth-session";
import { attachmentReferencesMarker, parseFileUploadMetadata, type AttachmentId } from "./file-upload-contract";
import {
  FileUploadStorageError,
  completeFileUpload,
  readUploadedFile,
  readUploadedFileRange,
  storeFileUploadChunk,
  type FileUploadBlobStore,
  type UploadedFileRange
} from "./file-upload-storage";
import { assertPreviewTenant } from "./org";
import { gatewayPrincipalForRequest } from "./runtime-auth";

export class FileUploadRouteError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "FileUploadRouteError";
  }
}

export interface FileUploadRouteDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly gatewayPrincipal?: typeof gatewayPrincipalForRequest;
  readonly clerkSession?: (request: Request) => Promise<VerifiedClerkSession | null>;
  readonly getTenant?: typeof getTenant;
  readonly withTenantDatabase?: typeof withTenantDatabase;
  readonly assertPreviewOrganization?: typeof assertPreviewOrganization;
  readonly assertPreviewTenant?: typeof assertPreviewTenant;
  readonly blobs?: FileUploadBlobStore;
}

type VerifiedClerkSession = NonNullable<Awaited<ReturnType<typeof verifySession>>>;

const MAX_CHUNK_BYTES = 1024 * 1024;
const MAX_METADATA_BODY_BYTES = 8 * 1024;

export async function verifiedFileUploadScope(
  request: Request,
  dependencies: FileUploadRouteDependencies = {}
): Promise<FileUploadScope> {
  const env = dependencies.env ?? process.env;
  const gateway = dependencies.gatewayPrincipal ?? gatewayPrincipalForRequest;
  const verifyClerk = dependencies.clerkSession ?? verifySession;
  const activeTenant = dependencies.getTenant ?? getTenant;
  const assertPreviewOrg = dependencies.assertPreviewOrganization ?? assertPreviewOrganization;
  const assertPreviewServiceTenant = dependencies.assertPreviewTenant ?? assertPreviewTenant;
  const token = bearerToken(request);
  let scope: FileUploadScope;

  if (token !== null && token === env.PUFFLE_GATEWAY_TOKEN) {
    const principal = gateway(request, env);
    if (principal === null || principal.principalType !== "service") throw new FileUploadRouteError(401, "unauthorized");
    const orgId = principal.attributes.orgId;
    if (typeof orgId !== "string" || orgId.length === 0) throw new FileUploadRouteError(401, "unauthorized");
    try {
      assertPreviewServiceTenant(orgId, env);
    } catch {
      throw new FileUploadRouteError(403, "preview_access_denied");
    }
    scope = { orgId, environment: runtimeEnvironment(env), owner: { kind: "service", principalId: principal.principalId } };
  } else {
    const session = await verifyClerk(request);
    if (session === null) throw new FileUploadRouteError(401, "unauthorized");
    if (session.orgId === null) throw new FileUploadRouteError(403, "no_organization");
    if (typeof session.userId !== "string" || session.userId.length === 0) throw new FileUploadRouteError(401, "unauthorized");
    try {
      assertPreviewOrg(session.clerkOrganizationId ?? undefined, env);
    } catch {
      throw new FileUploadRouteError(403, "preview_access_denied");
    }
    scope = { orgId: session.orgId, environment: runtimeEnvironment(env), owner: { kind: "member", principalId: `clerk:${session.userId}` } };
  }

  try {
    if (await activeTenant(scope.orgId) === null) throw new FileUploadRouteError(403, "tenant_unavailable");
  } catch (cause) {
    if (cause instanceof FileUploadRouteError) throw cause;
    throw new FileUploadRouteError(503, "attachment_storage_unavailable");
  }
  return scope;
}

export function fileUploadRoutes(dependencies: FileUploadRouteDependencies = {}): RouteDefinition[] {
  return [
    POST("/eve/v1/attachments", async (request) => routeResponse(async () => withRouteScope(request, dependencies, async (scope) => {
      const idempotencyKey = request.headers.get("idempotency-key") ?? "";
      if (idempotencyKey.length === 0 || idempotencyKey.length > 256) throw new FileUploadRouteError(400, "invalid_attachment");
      const body = await readBoundedRequestBody(request, MAX_METADATA_BODY_BYTES);
      let value: unknown;
      try { value = JSON.parse(new TextDecoder().decode(body)); }
      catch { throw new FileUploadRouteError(400, "invalid_attachment"); }
      let metadata;
      try { metadata = parseFileUploadMetadata(value); }
      catch { throw new FileUploadRouteError(400, "invalid_attachment"); }
      const { beginFileUpload } = await import("./file-upload-storage");
      const uploaded = await beginFileUpload(scope, metadata, idempotencyKey);
      return json(uploaded, 201);
    }))),
    PUT("/eve/v1/attachments/:id/chunks/:index", async (request, args) => routeResponse(async () => withRouteScope(request, dependencies, async (scope) => {
      const { id, index: indexText } = args.params;
      if (!id || !/^\d{1,2}$/.test(indexText ?? "")) throw new FileUploadRouteError(400, "invalid_attachment");
      const index = Number(indexText);
      if ((request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/octet-stream") {
        throw new FileUploadRouteError(400, "invalid_attachment");
      }
      if (request.headers.get("content-length") !== null && Number(request.headers.get("content-length")) > MAX_CHUNK_BYTES) {
        throw new FileUploadRouteError(413, "attachment_too_large");
      }
      const bytes = await readBoundedRequestBody(request, MAX_CHUNK_BYTES);
      if (bytes.byteLength === 0) throw new FileUploadRouteError(400, "invalid_attachment");
      await storeFileUploadChunk(scope, id, index, bytes, dependencies.blobs);
      return new Response(null, { status: 204, headers: noStoreHeaders() });
    }))),
    POST("/eve/v1/attachments/:id/complete", async (request, args) => routeResponse(async () => withRouteScope(request, dependencies, async (scope) => {
      if (!args.params.id) throw new FileUploadRouteError(400, "invalid_attachment");
      const body = await readBoundedRequestBody(request, 1);
      if (body.byteLength > 0) throw new FileUploadRouteError(400, "invalid_attachment");
      const uploaded = await completeFileUpload(scope, args.params.id, dependencies.blobs);
      return json(uploaded);
    }))),
    GET("/eve/v1/attachments/:id", async (request, args) => routeResponse(async () => withRouteScope(request, dependencies, async (scope) => {
      if (!args.params.id) throw new FileUploadRouteError(400, "invalid_attachment");
      const uploaded = await getFileUpload(scope, args.params.id);
      if (uploaded === null) throw new FileUploadRouteError(404, "attachment_not_found");
      return json(uploaded);
    }))),
    DELETE("/eve/v1/attachments/:id", async (request, args) => routeResponse(async () => withRouteScope(request, dependencies, async (scope) => {
      if (!args.params.id) throw new FileUploadRouteError(400, "invalid_attachment");
      const uploaded = await getFileUpload(scope, args.params.id);
      if (uploaded === null) throw new FileUploadRouteError(404, "attachment_not_found");
      if (!(await abortFileUpload(scope, args.params.id))) {
        if (uploaded.state === "deleted") return new Response(null, { status: 204, headers: noStoreHeaders() });
        throw new FileUploadRouteError(409, "attachment_conflict");
      }
      return new Response(null, { status: 204, headers: noStoreHeaders() });
    })))
  ];
}

export async function readOriginalFileForDownload(
  scope: FileUploadScope,
  attachmentId: string,
  sourceSessionIds: readonly string[],
  blobs?: FileUploadBlobStore,
  byteRange?: UploadedFileRange
): Promise<{
  readonly bytes: Uint8Array;
  readonly filename: string;
  readonly mediaType: string;
  readonly size: number;
  readonly range: { readonly start: number; readonly end: number } | "unsatisfiable" | null;
}> {
  const file = await getFileUpload(scope, attachmentId, sourceSessionIds);
  if (file === null || file.state !== "uploaded") throw new FileUploadRouteError(404, "attachment_not_found");
  if (byteRange === undefined) {
    const bytes = await readUploadedFile(scope, attachmentId, blobs, sourceSessionIds);
    return { bytes, filename: file.filename, mediaType: file.mediaType, size: file.bytes, range: null };
  }
  const result = await readUploadedFileRange(scope, attachmentId, byteRange, blobs, sourceSessionIds);
  if (result.bytes === null) {
    return { bytes: new Uint8Array(), filename: file.filename, mediaType: file.mediaType, size: result.size, range: "unsatisfiable" };
  }
  return { bytes: result.bytes, filename: file.filename, mediaType: file.mediaType, size: result.size, range: { start: result.start, end: result.end } };
}

export function attachmentReferencesMarkerForRoute(ids: readonly AttachmentId[]): string {
  return attachmentReferencesMarker(ids);
}

async function withRouteScope<T>(
  request: Request,
  dependencies: FileUploadRouteDependencies,
  work: (scope: FileUploadScope) => Promise<T>
): Promise<T> {
  const scope = await verifiedFileUploadScope(request, dependencies);
  const tenant = await (dependencies.getTenant ?? getTenant)(scope.orgId);
  if (tenant === null) throw new FileUploadRouteError(403, "tenant_unavailable");
  return await (dependencies.withTenantDatabase ?? withTenantDatabase)(tenant.postgresUrl, () => work(scope));
}

async function routeResponse(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof FileUploadRouteError) return json({ error: cause.code }, cause.status);
    if (cause instanceof FileUploadStorageError) {
      const status = cause.code === "attachment_not_found" ? 404
        : cause.code === "attachment_incomplete" || cause.code === "attachment_conflict" ? 409
          : cause.code === "attachment_integrity_mismatch" ? 422
            : cause.code === "attachment_expired" ? 410 : 503;
      if (cause.code === "attachment_quota_exceeded") return json({ error: cause.code }, 429);
      return json({ error: cause.code }, status);
    }
    if (cause instanceof TypeError) return json({ error: "invalid_attachment" }, 400);
    return json({ error: "attachment_storage_unavailable" }, 503);
  }
}

async function readBoundedRequestBody(request: Request, maximum: number): Promise<Uint8Array> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        throw new FileUploadRouteError(413, "attachment_too_large");
      }
      chunks.push(next.value);
    }
  } catch (cause) {
    if (cause instanceof FileUploadRouteError) throw cause;
    throw new FileUploadRouteError(400, "invalid_attachment");
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...noStoreHeaders(), "content-type": "application/json; charset=utf-8" }
  });
}

function noStoreHeaders(): Record<string, string> {
  return { "cache-control": "no-store", pragma: "no-cache" };
}

function bearerToken(request: Request): string | null {
  const value = request.headers.get("authorization");
  return value?.startsWith("Bearer ") === true ? value.slice(7).trim() : null;
}

function runtimeEnvironment(env: NodeJS.ProcessEnv): string {
  return env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV ?? (env.NODE_ENV === "production" ? "production" : "development");
}
