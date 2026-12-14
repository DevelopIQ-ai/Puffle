import { ensureDeploymentSecrets, open, sealingConfigured } from "@puffle/memory";
import {
  DriveBlobError, DriveBlobSizeLimitError, localBlobPath, localBlobStore,
  signedBlobRequest, writeLocalBlob
} from "../../../../../../agent/lib/drive-blobs";

interface BlobGrant {
  typ: "blob-grant";
  key: string;
  method: "GET" | "PUT";
  expiresAt: string;
  contentType?: string;
  download?: string;
  maxBytes?: number;
}

async function readGrant(request: Request, params: Promise<{ grant: string }>): Promise<BlobGrant | Response> {
  const dir = localBlobStore();
  if (dir === null) return new Response(null, { status: 404 });
  const { grant } = await params;
  if (typeof grant !== "string" || grant.length > 4096) return new Response(null, { status: 403 });
  if (!sealingConfigured()) await ensureDeploymentSecrets();
  let decoded: BlobGrant;
  try {
    const value: unknown = JSON.parse(open(grant));
    if (value === null || typeof value !== "object") throw new DriveBlobError("Invalid grant.");
    decoded = value as BlobGrant;
    if (decoded.typ !== "blob-grant" || (decoded.method !== "GET" && decoded.method !== "PUT") ||
      typeof decoded.key !== "string" || typeof decoded.expiresAt !== "string" ||
      (decoded.contentType !== undefined && typeof decoded.contentType !== "string") ||
      (decoded.download !== undefined && typeof decoded.download !== "string") ||
      (decoded.method === "PUT" && (!Number.isSafeInteger(decoded.maxBytes) || decoded.maxBytes! < 0))) {
      throw new DriveBlobError("Invalid grant.");
    }
    localBlobPath(dir, decoded.key);
    const remaining = Date.parse(decoded.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 900_000) {
      throw new DriveBlobError("Expired grant.");
    }
  } catch {
    return new Response(null, { status: 403 });
  }
  if (decoded.method !== request.method) return new Response(null, { status: 405 });
  return decoded;
}

export async function GET(request: Request, { params }: { params: Promise<{ grant: string }> }) {
  const grant = await readGrant(request, params);
  if (grant instanceof Response) return grant;
  let stored: Response;
  try {
    stored = await signedBlobRequest("GET", grant.key);
  } catch (cause) {
    return new Response(null, { status: cause instanceof DriveBlobError ? 403 : 500 });
  }
  if (!stored.ok || stored.body === null) {
    await stored.body?.cancel();
    return new Response(null, { status: stored.status });
  }
  const filename = grant.download?.replace(/[^\w.-]+/g, "_").slice(0, 120) || "download";
  const headers = new Headers({
    "cache-control": "private, no-store",
    "content-disposition": `attachment; filename="${filename}"`,
    "content-security-policy": "sandbox",
    "content-type": stored.headers.get("content-type") ?? "application/octet-stream",
    "x-content-type-options": "nosniff"
  });
  const length = stored.headers.get("content-length");
  if (length !== null) headers.set("content-length", length);
  return new Response(stored.body, { status: 200, headers });
}

export async function PUT(request: Request, { params }: { params: Promise<{ grant: string }> }) {
  const grant = await readGrant(request, params);
  if (grant instanceof Response) return grant;
  if (request.body === null) return new Response(null, { status: 400 });
  if (Number(request.headers.get("content-length")) > grant.maxBytes!) return new Response(null, { status: 413 });
  try {
    await writeLocalBlob(grant.key, request.body, grant.contentType ?? "application/octet-stream", grant.maxBytes!);
  } catch (cause) {
    return new Response(null, { status: cause instanceof DriveBlobSizeLimitError ? 413 : cause instanceof DriveBlobError ? 403 : 500 });
  }
  return new Response(null, { status: 200 });
}
