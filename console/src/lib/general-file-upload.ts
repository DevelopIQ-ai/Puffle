import type { ChatFileReference, ComposerAttachment, DriveFileReference, GeneralFileReference } from "./eve-chat";
import { ChatFileUploadError, createAttachmentUploadController } from "./chat-file-upload";
import { deleteDriveFile, driveFileDownload, listDrives, uploadDriveFile } from "./console-api";
import { forEachConcurrent } from "../../../agent/lib/bounded-concurrency";
import { MAX_DRIVE_ATTACHMENT_BYTES, safeAttachmentFilename } from "../../../agent/lib/file-upload-contract.ts";
import { uploadIdentityHeaders, type UploadIdentity } from "./upload-identity";

const CHUNK_BYTES = 1024 * 1024;
const MAX_FILE_BYTES = 25 * CHUNK_BYTES;
const MAX_FILES = 4;
const MAX_TOTAL_BYTES = 100 * CHUNK_BYTES;

export interface StoredGeneralFile extends GeneralFileReference { readonly sha256: string }
export type StoredChatFileReference = StoredGeneralFile | DriveFileReference;
interface UploadRecord extends StoredGeneralFile {
  readonly state: "uploading";
}

interface UploadInput {
  readonly expectedIdentity?: UploadIdentity;
  readonly attachments: readonly ComposerAttachment[];
  readonly submissionId: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly isCurrentScope?: () => boolean;
}
/** Uploads original browser bytes or verifies a ready attempt before ID-only Send. */
export async function uploadGeneralChatFiles(input: UploadInput): Promise<ChatFileReference[]> {
  return (await uploadGeneralRecords(input)).map((file) => "driveId" in file
    ? file
    : { id: file.id, filename: file.filename, mediaType: file.mediaType, bytes: file.bytes });
}

async function uploadGeneralRecords(input: UploadInput): Promise<StoredChatFileReference[]> {
  if (input.attachments.length > MAX_FILES) throw new Error("Attach up to four files per message.");
  const records: StoredChatFileReference[] = [];
  const fresh: StoredChatFileReference[] = [];
  const assertCurrentScope = () => {
    if (input.signal?.aborted || input.isCurrentScope?.() === false) {
      throw new ChatFileUploadError("Your account or workspace changed. Select the file again.", false);
    }
  };
  const options = { signal: input.signal, assertCurrentScope, expectedIdentity: input.expectedIdentity };
  let totalBytes = 0;
  try {
    for (let index = 0; index < input.attachments.length; index += 1) {
      assertCurrentScope();
      const attachment = input.attachments[index]!;
      const driveFile = await storedDriveFile(attachment, input, options);
      if (driveFile !== undefined) {
        records.push(driveFile);
        if (attachment.storedDriveFile === undefined) fresh.push(driveFile);
        continue;
      }
      const source = await attachmentBytes(attachment);
      if (source.bytes.byteLength > MAX_FILE_BYTES) throw new Error("Files must be 25 MiB or smaller.");
      totalBytes += source.bytes.byteLength;
      if (totalBytes > MAX_TOTAL_BYTES) throw new Error("Attachments in one message must total 100 MiB or less.");
      const digest = await sha256(source.bytes);
      assertCurrentScope();
      const previous = attachment.storedGeneralFile;
      if (previous !== undefined) {
        if (!/^att_[0-9a-f-]{36}$/i.test(previous.id) || previous.filename !== source.filename
          || previous.mediaType !== source.mediaType || previous.bytes !== source.bytes.byteLength || previous.sha256 !== digest) {
          throw new ChatFileUploadError("The file upload could not be verified. Attach the file again.", false);
        }
        const query = input.sessionId === undefined ? "" : `?sessionId=${encodeURIComponent(input.sessionId)}`;
        const verified = await requestJson<StoredGeneralFile & { state: string }>(`/api/chats/files/${encodeURIComponent(previous.id)}${query}`, {}, options);
        if (verified.id !== previous.id || verified.filename !== previous.filename || verified.mediaType !== previous.mediaType
          || verified.bytes !== previous.bytes || verified.sha256 !== digest || verified.state !== "uploaded") {
          throw new ChatFileUploadError("This upload is missing or expired. Attach the file again.", false);
        }
        records.push(previous);
        continue;
      }
      const idempotencyKey = `${input.submissionId}:${index}`;
      const init = await requestJson<UploadRecord>("/api/chats/files", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
        body: JSON.stringify({ filename: source.filename, mediaType: source.mediaType, bytes: source.bytes.byteLength, sha256: digest })
      }, options);
      validateUploadRecord(init, source);
      records.push({ ...init, sha256: digest });
      fresh.push({ ...init, sha256: digest });
      const chunks = Array.from({ length: Math.ceil(source.bytes.byteLength / CHUNK_BYTES) }, (_, index) => index);
      await forEachConcurrent(chunks, 3, async (chunkIndex) => {
        const chunk = source.bytes.subarray(chunkIndex * CHUNK_BYTES, Math.min((chunkIndex + 1) * CHUNK_BYTES, source.bytes.byteLength));
        const chunkBody = new ArrayBuffer(chunk.byteLength);
        new Uint8Array(chunkBody).set(chunk);
        await requestOk(`/api/chats/files/${encodeURIComponent(init.id)}/chunks/${chunkIndex}`, {
          method: "PUT", headers: { "content-type": "application/octet-stream" }, body: chunkBody
        }, options);
      });
      await requestOk(`/api/chats/files/${encodeURIComponent(init.id)}/complete`, { method: "POST" }, options);
    }
    return records;
  } catch (cause) {
    if (!input.signal?.aborted && input.isCurrentScope?.() !== false) {
      await Promise.allSettled(fresh.map((file) => "driveId" in file
        ? deleteDriveFile(file.driveId, file.name, input)
        : requestOk(`/api/chats/files/${encodeURIComponent(file.id)}`, { method: "DELETE" }, options)));
    }
    throw cause;
  }
}

async function storedDriveFile(attachment: ComposerAttachment, input: UploadInput, options: RequestScope): Promise<DriveFileReference | undefined> {
  const previous = attachment.storedDriveFile;
  if (previous !== undefined) {
    const verified = await driveFileDownload(previous.driveId, previous.name);
    options.assertCurrentScope?.();
    if (verified.file.name !== previous.name || verified.file.size !== previous.bytes
      || verified.file.contentType !== previous.mediaType) {
      throw new ChatFileUploadError("This file is missing from Drive. Attach it again.", false);
    }
    return previous;
  }
  const source = attachment.file;
  if (source === undefined || source.size <= MAX_FILE_BYTES) return undefined;
  const drives = await listDrives();
  options.assertCurrentScope?.();
  const drive = drives.find(({ kind }) => kind === "personal");
  if (drive === undefined) throw new ChatFileUploadError("Files over 25 MiB need a personal Drive.", false);
  const filename = attachment.filename?.trim() || source.name || "file";
  const mediaType = attachment.mediaType || source.type || "application/octet-stream";
  const name = `chat-attachments/${crypto.randomUUID()}/${safeAttachmentFilename(filename)}`;
  const uploaded = await uploadDriveFile(drive.id, source, {
    name, signal: input.signal, expectedIdentity: input.expectedIdentity, isCurrentScope: input.isCurrentScope
  });
  options.assertCurrentScope?.();
  if (uploaded.name !== name || uploaded.size !== source.size || uploaded.contentType !== mediaType) {
    throw new ChatFileUploadError("The file upload could not be verified. Try attaching it again.", false);
  }
  return { id: `drive_${crypto.randomUUID()}`, driveId: drive.id, name, filename, mediaType, bytes: uploaded.size };
}

export async function discardGeneralChatFiles(files: readonly ChatFileReference[], identity: { readonly signal?: AbortSignal; readonly isCurrentScope?: () => boolean; readonly expectedIdentity?: UploadIdentity } = {}): Promise<void> {
  const scope = { signal: identity.signal, expectedIdentity: identity.expectedIdentity, assertCurrentScope: () => {
    if (identity.signal?.aborted || identity.isCurrentScope?.() === false) throw new ChatFileUploadError("Your account or workspace changed.", false);
  } };
  await Promise.allSettled(files.map(async (file) => {
    scope.assertCurrentScope();
    if ("driveId" in file) { await deleteDriveFile(file.driveId, file.name, identity); return; }
    const response = await requestWithRetry(`/api/chats/files/${encodeURIComponent(file.id)}`, { method: "DELETE" }, scope);
    await response.body?.cancel();
  }));
}

async function attachmentBytes(attachment: ComposerAttachment): Promise<{ bytes: Uint8Array; filename: string; mediaType: string }> {
  const filename = attachment.filename?.trim() || "file";
  const mediaType = attachment.mediaType || "application/octet-stream";
  if (attachment.file !== undefined) return { bytes: new Uint8Array(await attachment.file.arrayBuffer()), filename, mediaType };
  const match = /^data:([^;,]+)?;base64,([A-Za-z0-9+/]*={0,2})$/.exec(attachment.url);
  if (match === null || match[2] === undefined) throw new Error("Reselect this file to upload it.");
  const binary = atob(match[2]);
  return { bytes: Uint8Array.from(binary, (character) => character.charCodeAt(0)), filename, mediaType };
}

interface RequestScope { readonly signal?: AbortSignal; readonly assertCurrentScope?: () => void; readonly expectedIdentity?: UploadIdentity }

async function requestJson<T>(url: string, init: RequestInit, scope: RequestScope = {}): Promise<T> {
  const response = await requestWithRetry(url, init, scope);
  const body = await response.json().catch(() => null) as T | null;
  scope.assertCurrentScope?.();
  if (!response.ok || body === null) throw uploadError(response.status);
  return body;
}

async function requestOk(url: string, init: RequestInit, scope: RequestScope = {}): Promise<void> {
  const response = await requestWithRetry(url, init, scope);
  await response.body?.cancel();
  scope.assertCurrentScope?.();
  if (!response.ok) throw uploadError(response.status);
}

async function requestWithRetry(url: string, init: RequestInit, scope: RequestScope = {}): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    scope.assertCurrentScope?.();
    try {
      const headers = new Headers(init.headers);
      for (const [name, value] of Object.entries(uploadIdentityHeaders(scope.expectedIdentity))) headers.set(name, value);
      const response = await fetch(url, { ...init, headers, ...(scope.signal === undefined ? {} : { signal: scope.signal }) });
      scope.assertCurrentScope?.();
      if (response.status < 500 || attempt === 2) return response;
      await response.body?.cancel();
      lastError = uploadError(response.status);
    } catch (cause) {
      scope.assertCurrentScope?.();
      lastError = cause;
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error("The file upload could not reach the server.");
}

function validateUploadRecord(value: UploadRecord, source: { filename: string; mediaType: string; bytes: Uint8Array }): void {
  if (typeof value !== "object" || value === null || !/^att_[0-9a-f-]{36}$/i.test(value.id)
    || value.filename !== source.filename || value.mediaType !== source.mediaType
    || value.bytes !== source.bytes.byteLength || value.state !== "uploading") {
    throw new Error("The file upload could not be initialized.");
  }
}

function uploadError(status: number): Error {
  const error = (message: string) => new ChatFileUploadError(message, status >= 500 || status === 408 || status === 429);
  if (status === 401 || status === 403) return error("Your session cannot upload this file. Reload and try again.");
  if (status === 413) return error("Files must be 25 MiB or smaller.");
  if (status === 409 || status === 422) return error("The file upload could not be verified. Try attaching it again.");
  if (status === 404 || status === 410) return error("This upload expired. Attach the file again.");
  return error("The file could not be uploaded. Try again.");
}

function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.readAsDataURL(file);
  });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}


/** One draft owns its general-file uploads and the references handed to Send. */
export function createGeneralFileUploadController(scope: { readonly draftKey: string; readonly sessionId?: string; readonly expectedIdentity?: UploadIdentity },
  deps: { read?: (file: File) => Promise<string> } = {}, isCurrentIdentity: () => boolean = () => true) {
  return createAttachmentUploadController<StoredChatFileReference>(scope, {
    validate(file) {
      if (file.size > MAX_DRIVE_ATTACHMENT_BYTES) throw new ChatFileUploadError("Files must be 10 GB or smaller.", false);
    },
    read(file) { return file.size > MAX_FILE_BYTES ? Promise.resolve("") : (deps.read ?? readFileDataUrl)(file); },
    store: input => uploadGeneralRecords({ ...input, expectedIdentity: scope.expectedIdentity, submissionId: crypto.randomUUID() }),
    discard: input => discardGeneralChatFiles(input.files, { ...input, expectedIdentity: scope.expectedIdentity }),
    prepared: (attachment, stored) => "driveId" in stored
      ? { ...attachment, storedDriveFile: stored, url: "" }
      : { ...attachment, storedGeneralFile: stored },
    capture: (attachment, promise) => ({ ...attachment, generalFileUpload: { get promise() { return promise(); } } }),
  }, isCurrentIdentity);
}
