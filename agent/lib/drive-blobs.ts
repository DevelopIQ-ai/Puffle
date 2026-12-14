import { createHash, createHmac, randomUUID } from "node:crypto";
import { createWriteStream, constants } from "node:fs";
import { lstat, mkdir, open, opendir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, parse, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Where a drive's bytes actually live: one S3-compatible bucket for the
 * deployment, keyed by org and drive. A drive file is a real file of any type
 * now, up to ten gigabytes, which is more than a row in postgres should ever
 * hold, so the bytes go to the bucket and only the fact of them stays in the
 * tenant database.
 *
 * The browser talks to the bucket directly through a signed url that this
 * process mints after checking the asking member's access, so a ten gigabyte
 * upload never passes through the console and a link cannot be shared onwards:
 * it is signed for one key, one method and fifteen minutes.
 *
 * No sdk. Signing is the documented sigv4 string-to-sign, which is a page of
 * hashing, against every provider that speaks S3 (aws, r2, minio, supabase).
 */

const SERVICE = "s3";
const ALGORITHM = "AWS4-HMAC-SHA256";
const UNSIGNED = "UNSIGNED-PAYLOAD";
/** Long enough for a slow ten gigabyte upload, short enough that a leaked link is stale. */
export const SIGNED_URL_SECONDS = 15 * 60;

export class DriveBlobError extends Error {}
export class DriveBlobSizeUnavailableError extends DriveBlobError {}
export class DriveBlobSizeLimitError extends DriveBlobError {}

interface Bucket {
  accessKeyId: string;
  bucket: string;
  /** The bucket's own origin, already including the bucket for path-style hosts. */
  endpoint: URL;
  pathStyle: boolean;
  region: string;
  secretAccessKey: string;
}

type BlobScope = "drive" | "chat-artifact" | "chat-image";

function bucket(scope: BlobScope = "drive"): Bucket {
  const prefix = scope === "chat-image" ? "PUFFLE_CHAT_IMAGE" : "PUFFLE_DRIVE";
  const bucketName = process.env[`${prefix}_BUCKET`] ?? "";
  const accessKeyId = process.env[`${prefix}_S3_ACCESS_KEY_ID`] ?? "";
  const secretAccessKey = process.env[`${prefix}_S3_SECRET_ACCESS_KEY`] ?? "";
  if (bucketName === "" || accessKeyId === "" || secretAccessKey === "") {
    throw new DriveBlobError(
      `Storage needs ${prefix}_BUCKET, ${prefix}_S3_ACCESS_KEY_ID and ${prefix}_S3_SECRET_ACCESS_KEY.`
    );
  }
  const region = process.env[`${prefix}_S3_REGION`] ?? "auto";
  const configured = process.env[`${prefix}_S3_ENDPOINT`] ?? "";
  // A custom endpoint is r2, minio or supabase, and those address a bucket by
  // path. Plain aws addresses it by host.
  const pathStyle = configured !== "";
  const endpoint = new URL(configured === "" ? `https://${bucketName}.s3.${region}.amazonaws.com` : configured);
  return { accessKeyId, bucket: bucketName, endpoint, pathStyle, region, secretAccessKey };
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: Uint8Array | string, value: string): Buffer {
  return createHmac("sha256", key).update(value).digest();
}

/** Every path segment is escaped, but the separators between them are not. */
function encodeKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function stamps(now: Date): { date: string; dateTime: string } {
  const dateTime = `${now.toISOString().replace(/[-:]/g, "").split(".")[0]}Z`;
  return { date: dateTime.slice(0, 8), dateTime };
}

function signingKey(config: Bucket, date: string): Buffer {
  const dateKey = hmac(`AWS4${config.secretAccessKey}`, date);
  const regionKey = hmac(dateKey, config.region);
  const serviceKey = hmac(regionKey, SERVICE);
  return hmac(serviceKey, "aws4_request");
}

function objectUrl(config: Bucket, key: string): URL {
  const prefix = config.pathStyle ? `/${config.bucket}` : "";
  return new URL(`${prefix}${config.endpoint.pathname.replace(/\/$/, "")}/${encodeKey(key)}`, config.endpoint);
}

function credentialScope(config: Bucket, date: string): string {
  return `${date}/${config.region}/${SERVICE}/aws4_request`;
}

function signature(config: Bucket, canonical: string, dateTime: string, date: string): string {
  const toSign = [ALGORITHM, dateTime, credentialScope(config, date), sha256(canonical)].join("\n");
  return createHmac("sha256", signingKey(config, date)).update(toSign).digest("hex");
}

/** Strict RFC 3986 URI encoder for AWS SigV4 specification. */
function strictUriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * A url the browser can use once, for one method on one key. The payload is
 * unsigned because the point is that this process never sees those bytes.
 */
export async function signedUrl(
  method: "GET" | "PUT",
  key: string,
  options: { contentType?: string; download?: string; expiresIn?: number; maxBytes?: number } = {}
): Promise<string> {
  if (localBlobStore() !== null) {
    const { ensureDeploymentSecrets, seal, sealingConfigured } = await import("@puffle/memory");
    localBlobPath(localBlobStore()!, key);
    if (method === "PUT" && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes! < 0)) {
      throw new DriveBlobError("A local upload needs a bounded byte claim.");
    }
    if (!sealingConfigured()) await ensureDeploymentSecrets();
    const expiresIn = options.expiresIn ?? SIGNED_URL_SECONDS;
    if (!Number.isSafeInteger(expiresIn) || expiresIn < 1 || expiresIn > SIGNED_URL_SECONDS) {
      throw new DriveBlobError("Invalid blob grant lifetime.");
    }
    return `/api/blobs/${seal(JSON.stringify({
      typ: "blob-grant", method, key,
      expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
      ...(options.contentType === undefined ? {} : { contentType: options.contentType }),
      ...(options.download === undefined ? {} : { download: options.download }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes })
    }))}`;
  }
  const config = bucket();
  const { date, dateTime } = stamps(new Date());
  const url = objectUrl(config, key);
  const query = new URLSearchParams({
    "X-Amz-Algorithm": ALGORITHM,
    "X-Amz-Credential": `${config.accessKeyId}/${credentialScope(config, date)}`,
    "X-Amz-Date": dateTime,
    "X-Amz-Expires": String(options.expiresIn ?? SIGNED_URL_SECONDS),
    "X-Amz-SignedHeaders": "host"
  });
  if (options.download !== undefined) {
    // The stored key is a uuid, so the browser is told the name the person gave.
    query.set("response-content-disposition", `attachment; filename="${options.download.replace(/["\\]/g, "")}"`);
  }
  if (options.contentType !== undefined) query.set("response-content-type", options.contentType);
  const canonicalQuery = [...query.entries()]
    .map(([name, value]) => [strictUriEncode(name), strictUriEncode(value)] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const canonical = [
    method,
    url.pathname,
    canonicalQuery,
    `host:${url.host}\n`,
    "host",
    UNSIGNED
  ].join("\n");
  const sig = signature(config, canonical, dateTime, date);
  return `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

const CONTENT_TYPE_SUFFIX = ".content-type";
const STAGED_PART = /\.part-[0-9a-f-]{36}$/;
const activeStagedWrites = new Set<string>();
let lastLocalReap = 0;

export function localBlobStore(): string | null {
  const dir = process.env.PUFFLE_BLOB_DIR?.trim();
  return dir ? dir : null;
}

export function localBlobPath(dir: string, key: string): string {
  const segments = key.split("/");
  if (segments.length < 3 || segments[0] !== "orgs" || segments.some((segment) =>
    segment === "" || segment === "." || segment === ".." || /[\\\x00-\x1f\x7f]/.test(segment)) ||
    key.endsWith(CONTENT_TYPE_SUFFIX) || STAGED_PART.test(key)) {
    throw new DriveBlobError("Refusing a blob key outside the store.");
  }
  return join(resolve(dir), ...segments);
}

async function regularOrMissing(path: string): Promise<"regular" | "missing"> {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new DriveBlobError("Refusing a non-file blob path.");
    return "regular";
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw cause;
  }
}

async function safeBlobDirectory(dir: string, parent: string, create: boolean): Promise<void> {
  const root = resolve(dir);
  if (parent !== root && !parent.startsWith(`${root}${sep}`)) throw new DriveBlobError("Invalid blob parent.");
  let current = parse(root).root;
  const parts = parent.slice(current.length).split(sep).filter(Boolean);
  for (const part of parts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (!info.isDirectory()) throw new DriveBlobError("Refusing a symlink or non-directory blob parent.");
      if ((current === root || current.startsWith(`${root}${sep}`)) && (info.mode & 0o077)) {
        throw new DriveBlobError("Refusing a public blob directory.");
      }
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT" || !create) throw cause;
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (race) {
        if ((race as NodeJS.ErrnoException).code !== "EEXIST") throw race;
      }
      const info = await lstat(current);
      if (!info.isDirectory()) throw new DriveBlobError("Refusing a symlink or non-directory blob parent.");
      if ((current === root || current.startsWith(`${root}${sep}`)) && (info.mode & 0o077)) {
        throw new DriveBlobError("Refusing a public blob directory.");
      }
    }
  }
}

async function localBlobContentType(path: string): Promise<string> {
  const sidecar = `${path}${CONTENT_TYPE_SUFFIX}`;
  if (await regularOrMissing(sidecar) === "missing") return "application/octet-stream";
  const handle = await open(sidecar, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return safeLocalContentType((await handle.readFile("utf8")).trim()); }
  finally { await handle.close(); }
}

function safeLocalContentType(value: string): string {
  return /^[\x20-\x7e]{1,255}$/.test(value) ? value : "application/octet-stream";
}

export async function reapAbandonedLocalBlobs(dir: string, force = false): Promise<void> {
  if (!force && Date.now() - lastLocalReap < 60_000) return;
  lastLocalReap = Date.now();
  const cutoff = Date.now() - SIGNED_URL_SECONDS * 1000;
  const staging = join(resolve(dir), ".staged");
  await safeBlobDirectory(dir, staging, true);
  let scanned = 0;
  for await (const entry of await opendir(staging)) {
    if (++scanned > 10_000) break;
    const path = join(staging, entry.name);
    if (entry.isFile() && STAGED_PART.test(entry.name) && !activeStagedWrites.has(path)) {
      const info = await lstat(path).catch(() => null);
      if (info?.isFile() && info.mtimeMs < cutoff) await unlink(path).catch(() => undefined);
    }
  }
}

async function stagedWrite(dir: string, path: string, write: (staged: string) => Promise<void>): Promise<void> {
  const staging = join(resolve(dir), ".staged");
  await safeBlobDirectory(dir, staging, true);
  const staged = join(staging, `.part-${randomUUID()}`);
  activeStagedWrites.add(staged);
  try {
    await write(staged);
    await regularOrMissing(path);
    await rename(staged, path);
  } catch (cause) {
    await unlink(staged).catch(() => undefined);
    throw cause;
  } finally {
    activeStagedWrites.delete(staged);
  }
}

async function storeLocalContentType(dir: string, path: string, contentType: string): Promise<void> {
  const sidecar = `${path}${CONTENT_TYPE_SUFFIX}`;
  await stagedWrite(dir, sidecar, async (staged) => {
    await writeFile(staged, safeLocalContentType(contentType), { flag: "wx", mode: 0o600 });
  });
}

async function localBlobRequest(
  dir: string, method: "DELETE" | "GET" | "HEAD" | "PUT", key: string,
  body?: Uint8Array, contentType?: string
): Promise<Response> {
  const path = localBlobPath(dir, key);
  try {
    await safeBlobDirectory(dir, dirname(path), method === "PUT");
    if (method === "PUT") {
      if (body === undefined) return new Response(null, { status: 400 });
      await reapAbandonedLocalBlobs(dir);
      await regularOrMissing(`${path}${CONTENT_TYPE_SUFFIX}`);
      await stagedWrite(dir, path, (staged) => writeFile(staged, body, { flag: "wx", mode: 0o600 }));
      await storeLocalContentType(dir, path, contentType ?? "application/octet-stream");
      return new Response(null, { status: 200 });
    }
    if (await regularOrMissing(path) === "missing") return new Response(null, { status: 404 });
    if (method === "DELETE") {
      await regularOrMissing(`${path}${CONTENT_TYPE_SUFFIX}`);
      await unlink(path);
      await unlink(`${path}${CONTENT_TYPE_SUFFIX}`).catch((cause: NodeJS.ErrnoException) => {
        if (cause.code !== "ENOENT") throw cause;
      });
      return new Response(null, { status: 200 });
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    let streaming = false;
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new DriveBlobError("Refusing a non-file blob path.");
      const headers = { "content-length": String(info.size), "content-type": await localBlobContentType(path) };
      if (method === "HEAD") return new Response(null, { status: 200, headers });
      const stream = Readable.toWeb(handle.createReadStream({ autoClose: true })) as ReadableStream<Uint8Array>;
      streaming = true;
      return new Response(stream, { status: 200, headers });
    } finally {
      if (!streaming) await handle.close();
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return new Response(null, { status: 404 });
    throw cause;
  }
}

export async function writeLocalBlob(
  key: string, body: ReadableStream<Uint8Array>, contentType: string, maxBytes: number
): Promise<void> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new DriveBlobSizeLimitError("Invalid upload byte limit.");
  const dir = localBlobStore();
  if (dir === null) throw new DriveBlobError("Local blob storage is disabled.");
  const path = localBlobPath(dir, key);
  await safeBlobDirectory(dir, dirname(path), true);
  await reapAbandonedLocalBlobs(dir);
  await regularOrMissing(`${path}${CONTENT_TYPE_SUFFIX}`);
  await stagedWrite(dir, path, async (staged) => {
    const reader = body.getReader();
    let received = 0;
    const limited = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        received += value.byteLength;
        if (received > maxBytes) {
          await reader.cancel().catch(() => undefined);
          controller.error(new DriveBlobSizeLimitError("Blob exceeds granted byte limit."));
          return;
        }
        controller.enqueue(value);
      },
      async cancel(reason) { await reader.cancel(reason).catch(() => undefined); }
    });
    await pipeline(
      Readable.fromWeb(limited as unknown as import("node:stream/web").ReadableStream<Uint8Array>),
      createWriteStream(staged, { flags: "wx", mode: 0o600 })
    );
  });
  await storeLocalContentType(dir, path, contentType);
}

export async function signedBlobRequest(
  method: "DELETE" | "GET" | "HEAD" | "PUT",
  key: string,
  body?: Uint8Array,
  contentType?: string,
  scope: BlobScope = "drive",
  range?: string
): Promise<Response> {
  const dir = localBlobStore();
  if (dir !== null) return localBlobRequest(dir, method, key, body, contentType);
  const config = bucket(scope);
  const { date, dateTime } = stamps(new Date());
  const url = objectUrl(config, key);
  const payload = body === undefined ? sha256("") : sha256(body);
  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": dateTime
  };
  if (contentType !== undefined) headers["content-type"] = contentType;
  if (range !== undefined) headers["range"] = range;
  const names = Object.keys(headers).sort();
  const canonical = [
    method,
    url.pathname,
    "",
    `${names.map((name) => `${name}:${headers[name]}`).join("\n")}\n`,
    names.join(";"),
    payload
  ].join("\n");
  const authorization = [
    `${ALGORITHM} Credential=${config.accessKeyId}/${credentialScope(config, date)}`,
    `SignedHeaders=${names.join(";")}`,
    `Signature=${signature(config, canonical, dateTime, date)}`
  ].join(", ");
  const { host: _host, ...sent } = headers;
  return await fetch(url, {
    body: body as BodyInit | undefined,
    headers: { ...sent, authorization },
    method,
    ...(scope === "drive" ? {} : { signal: AbortSignal.timeout(15_000), redirect: "error" as const })
  });
}

/** A key nobody can guess and nobody can walk: the org and drive are the folders. */
export function blobKey(orgId: string, driveId: string): string {
  return `orgs/${encodeURIComponent(orgId)}/drives/${driveId}/${randomUUID()}`;
}

/**
 * Names one upload arrival without disclosing its bucket key: the key carries
 * the storage layout, so what reaches a file listing or a run's payload is
 * this digest instead. Re-uploading a name mints a new key, so a run can tell
 * the arrival that triggered it was superseded by comparing ids.
 */
export function arrivalIdForBlobKey(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

/**
 * A usable byte count: the total a content-range ends with, or a content-length,
 * which names the whole object's size only when the answer carries all of it.
 * A 206 names the part, and a failed answer's length is only its error body.
 */
function reportedSize(response: Response): number | null {
  const ranged = response.headers.get("content-range");
  if (ranged !== null) {
    const total = Number(ranged.split("/").pop());
    if (Number.isSafeInteger(total) && total >= 0) return total;
  }
  if (!response.ok || response.status === 206) return null;
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const size = Number(contentLength);
    if (Number.isSafeInteger(size) && size >= 0) return size;
  }
  return null;
}

/**
 * What the bucket says is there, which is the only trustworthy size: the browser
 * uploaded straight to the bucket, so what it claimed it would send is a wish.
 * A HEAD that answers without a size is asked again as a one byte range read,
 * whose content-range still reports the whole object's length, rather than
 * trusting any size a client supplied.
 */
export async function storedBlob(key: string): Promise<{ contentType: string; size: number } | null> {
  const response = await signedBlobRequest("HEAD", key);
  if (response.status === 404 || response.status === 403) return null;
  if (!response.ok) throw new DriveBlobError(`The bucket refused to describe that file (${response.status}).`);
  const contentType = response.headers.get("content-type") ?? "application/octet-stream";
  const size = reportedSize(response);
  if (size !== null) return { contentType, size };
  const ranged = await signedBlobRequest("GET", key, undefined, undefined, "drive", "bytes=0-0");
  // A 416 to a read of the first byte still reports the size in its
  // content-range: the only file with no first byte is an empty one.
  const measured = ranged.ok || ranged.status === 416 ? reportedSize(ranged) : null;
  // Consume the one byte (or the empty refusal) instead of cancelling the body:
  // a cancelled body can leave the request half settled in runtimes that proxy
  // fetch, which wedges the caller while nothing else is left to run.
  await ranged.arrayBuffer().catch(() => new ArrayBuffer(0));
  if (measured !== null) return { contentType, size: measured };
  throw new DriveBlobSizeUnavailableError("The bucket did not report a usable file size.");
}

/** Writing bytes from this process, which is how puffle puts a text file in a drive. */
export async function putBlob(key: string, body: Uint8Array, contentType: string): Promise<void> {
  const response = await signedBlobRequest("PUT", key, body, contentType);
  if (!response.ok) throw new DriveBlobError(`The bucket refused that file (${response.status}).`);
}

/** Reading bytes into this process, for a file small enough to be worth reading. */
export async function getBlob(key: string): Promise<Uint8Array | null> {
  const response = await signedBlobRequest("GET", key);
  if (response.status === 404) return null;
  if (!response.ok) throw new DriveBlobError(`The bucket refused to read that file (${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

/** A key already forgotten by the database. A bucket that says no is not fatal. */
export async function deleteBlob(key: string, scope: BlobScope = "drive"): Promise<void> {
  const response = await signedBlobRequest("DELETE", key, undefined, undefined, scope);
  if (!response.ok && response.status !== 404) {
    throw new DriveBlobError(`The bucket refused to delete that file (${response.status}).`);
  }
}
