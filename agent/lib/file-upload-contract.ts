export type AttachmentId = `att_${string}`;

export type UploadOwner =
  | { readonly kind: "member"; readonly principalId: string }
  | { readonly kind: "service"; readonly principalId: string };

export interface FileUploadMetadata {
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface UploadedFile extends FileUploadMetadata {
  readonly id: AttachmentId;
  readonly state: "uploading" | "uploaded" | "expired" | "deleted";
}

export interface AttachmentReference {
  readonly id: AttachmentId;
}

export type DriveAttachmentId = `drive_${string}`;

/** A large file the browser put in Drive instead of the chunk upload ledger. */
export interface DriveFileAttachmentReference {
  readonly id: DriveAttachmentId;
  readonly driveId: string;
  /** The file's name inside the drive, including any folder prefix. */
  readonly name: string;
  /** The name the sender saw and the chat should show. */
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
}

export interface SandboxFileManifest extends FileUploadMetadata {
  readonly id: AttachmentId;
  readonly path: string;
}

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_DRIVE_ATTACHMENT_BYTES = 10 * 1024 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_TOTAL_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;
export const MAX_ATTACHMENT_FILENAME_BYTES = 255;

const ATTACHMENT_ID = /^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DRIVE_ATTACHMENT_ID = /^drive_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DRIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MARKER_PREFIX = "[[puffle-attachments:v1";
const MARKER = /\[\[puffle-attachments:v1;([^\]]*)\]\]/g;
const DRIVE_MARKER_PREFIX = "[[puffle-drive-files:v1";
const DRIVE_MARKER = /\[\[puffle-drive-files:v1;([^\]]*)\]\]/g;

export function isAttachmentId(value: unknown): value is AttachmentId {
  return typeof value === "string" && ATTACHMENT_ID.test(value);
}

export function isDriveAttachmentId(value: unknown): value is DriveAttachmentId {
  return typeof value === "string" && DRIVE_ATTACHMENT_ID.test(value);
}

export function parseFileUploadMetadata(value: unknown): FileUploadMetadata {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("invalid file upload metadata");
  }
  const record = value as Record<string, unknown>;
  const filename = record.filename;
  const mediaType = record.mediaType;
  const bytes = record.bytes;
  const sha256 = record.sha256;
  if (typeof filename !== "string" || filename.trim().length === 0 || new TextEncoder().encode(filename).byteLength > MAX_ATTACHMENT_FILENAME_BYTES) {
    throw new TypeError("invalid file upload filename");
  }
  if (typeof mediaType !== "string" || mediaType.length === 0 || mediaType.length > 255 || /[\r\n\0]/.test(mediaType)) {
    throw new TypeError("invalid file upload mediaType");
  }
  if (!Number.isSafeInteger(bytes) || (bytes as number) < 0 || (bytes as number) > MAX_ATTACHMENT_BYTES) {
    throw new TypeError("invalid file upload bytes");
  }
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(sha256)) {
    throw new TypeError("invalid file upload sha256");
  }
  return { filename, mediaType, bytes: bytes as number, sha256: sha256.toLowerCase() };
}

export function attachmentReferencesMarker(references: readonly AttachmentReference[] | readonly AttachmentId[]): string {
  const ids = references.map((reference) => typeof reference === "string" ? reference : reference.id);
  validateAttachmentIds(ids);
  return `${MARKER_PREFIX};${ids.join(";")}]]`;
}

export function parseAttachmentReferences(message: string, options?: { merged?: boolean }): { readonly message: string; readonly references: readonly AttachmentReference[] } {
  if (typeof message !== "string") throw new TypeError("invalid attachment message");
  const prefixCount = message.split(MARKER_PREFIX).length - 1;
  if (prefixCount === 0) return { message, references: [] };
  const matches = [...message.matchAll(MARKER)];
  if (matches.length !== prefixCount) throw new TypeError("malformed attachment marker");
  const references: AttachmentReference[] = [];
  for (const match of matches) {
    const entries = match[1] === "" ? [] : match[1]!.split(";");
    validateAttachmentIds(entries);
    references.push(...entries.map((id) => ({ id: id as AttachmentId })));
  }
  if (options?.merged !== true && references.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new TypeError("too many attachments");
  const cleaned = message.replace(MARKER, "").replace(/[ \t]*\n[ \t]*$/, "").trimEnd();
  return { message: cleaned, references };
}

export function driveFileReferencesMarker(files: readonly DriveFileAttachmentReference[]): string {
  validateDriveFileReferences(files);
  return `${DRIVE_MARKER_PREFIX};${encodeURIComponent(JSON.stringify(files))}]]`;
}

export function parseDriveFileReferences(message: string, options?: { merged?: boolean }): { readonly message: string; readonly files: readonly DriveFileAttachmentReference[] } {
  if (typeof message !== "string") throw new TypeError("invalid attachment message");
  const prefixCount = message.split(DRIVE_MARKER_PREFIX).length - 1;
  if (prefixCount === 0) return { message, files: [] };
  const matches = [...message.matchAll(DRIVE_MARKER)];
  if (matches.length !== prefixCount) throw new TypeError("malformed drive attachment marker");
  const files: DriveFileAttachmentReference[] = [];
  for (const match of matches) {
    let decoded: unknown;
    try { decoded = JSON.parse(decodeURIComponent(match[1] ?? "")); }
    catch { throw new TypeError("malformed drive attachment marker"); }
    if (!Array.isArray(decoded)) throw new TypeError("malformed drive attachment marker");
    for (const decodedFile of decoded) {
      const file = validateDriveFileReference(decodedFile);
      const existing = files.find((candidate) => candidate.id === file.id);
      if (existing === undefined) files.push(file);
      else if (existing.driveId !== file.driveId || existing.name !== file.name || existing.filename !== file.filename
        || existing.mediaType !== file.mediaType || existing.bytes !== file.bytes) {
        throw new TypeError("duplicate attachment id");
      }
    }
  }
  if (options?.merged !== true && files.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new TypeError("too many attachments");
  if (new Set(files.map((file) => `${file.driveId}:${file.name}`)).size !== files.length) throw new TypeError("duplicate drive file");
  const cleaned = message.replace(DRIVE_MARKER, "").replace(/[ \t]*\n[ \t]*$/, "").trimEnd();
  return { message: cleaned, files };
}

function validateDriveFileReferences(files: readonly DriveFileAttachmentReference[]): void {
  if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new TypeError("too many attachments");
  for (const file of files) validateDriveFileReference(file);
  if (new Set(files.map(({ id }) => id)).size !== files.length) throw new TypeError("duplicate attachment id");
  if (new Set(files.map((file) => `${file.driveId}:${file.name}`)).size !== files.length) throw new TypeError("duplicate drive file");
}

function validateDriveFileReference(value: unknown): DriveFileAttachmentReference {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("malformed drive attachment");
  const record = value as Record<string, unknown>;
  const { bytes, driveId, filename, id, mediaType, name } = record;
  if (!isDriveAttachmentId(id) || typeof driveId !== "string" || !DRIVE_ID.test(driveId)
    || typeof name !== "string" || name.length === 0 || name.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(name)
    || name.split("/").some((segment) => segment.length === 0 || segment === "." || segment === ".." || segment.length > 255 || segment.trim() !== segment)
    || typeof filename !== "string" || filename.trim().length === 0 || new TextEncoder().encode(filename).byteLength > MAX_ATTACHMENT_FILENAME_BYTES
    || typeof mediaType !== "string" || mediaType.length === 0 || mediaType.length > 255 || /[\r\n\0]/.test(mediaType)
    || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_DRIVE_ATTACHMENT_BYTES) {
    throw new TypeError("malformed drive attachment");
  }
  return { id, driveId, name, filename, mediaType, bytes };
}

export function safeAttachmentFilename(filename: string): string {
  const basename = filename.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const safe = basename
    .replace(/[\u0000-\u001f\u007f]/g, "_")
    .replace(/[^\w.-]+/g, "_")
    .replace(/^\.+$/, "")
    .replace(/^_+|_+$/g, "");
  return safe.length > 0 ? safe.slice(0, MAX_ATTACHMENT_FILENAME_BYTES) : "file";
}

function validateAttachmentIds(ids: readonly string[]): void {
  if (ids.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new TypeError("too many attachments");
  if (ids.some((id) => !isAttachmentId(id))) throw new TypeError("malformed attachment marker");
  if (new Set(ids).size !== ids.length) throw new TypeError("duplicate attachment id");
}
