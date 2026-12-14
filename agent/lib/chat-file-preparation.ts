import { createHash } from "node:crypto";
import {
  claimChatFileCopy,
  completeChatFileCopy,
  failChatFileCopy,
  reviewChatFileCopy,
  type ChatFileCopyScope
} from "./chat-file-copies.ts";
import { chatFileUploadStagingId, loadUploadedChatFile, STORED_CHAT_FILE_ID, UPLOADED_CHAT_FILE_ID, type StoredChatFile } from "./chat-files.ts";
import { safeAttachmentFilename } from "./file-upload-contract.ts";
import {
  AttachmentPreparationError,
  ensureSafeAttachmentDirectory,
  type AttachmentComputer,
  type AttachmentPreparationErrorCode
} from "./file-attachment-preparation.ts";
import { captureFileAttachmentTelemetry, measureAttachmentStage, type AttachmentStage } from "./file-upload-telemetry.ts";

const MAX_PREPARATION_MS = 60_000;
const TRANSIENT_RETRIES = [0, 250, 1_000] as const;
const CHAT_FILE_DIRECTORY = /^attachments\/pdf_[a-f0-9]{16}\/[-\w.]{1,255}$/;

export interface PreparedChatFile {
  readonly id: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly path: string;
}

export interface ChatFilePreparationStore {
  claim(input: Parameters<typeof claimChatFileCopy>[0]): ReturnType<typeof claimChatFileCopy>;
  complete(input: Parameters<typeof completeChatFileCopy>[0]): ReturnType<typeof completeChatFileCopy>;
  fail(input: Parameters<typeof failChatFileCopy>[0]): Promise<void>;
  review(input: Parameters<typeof reviewChatFileCopy>[0]): Promise<boolean>;
}

const databaseStore: ChatFilePreparationStore = {
  claim: claimChatFileCopy,
  complete: completeChatFileCopy,
  fail: failChatFileCopy,
  review: reviewChatFileCopy
};

export interface PrepareUploadedChatFilesInput {
  readonly scope: ChatFileCopyScope;
  /** Verified console principal (raw Clerk user id) that staged the chunks. */
  readonly principalId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly files: readonly StoredChatFile[];
  readonly sourceSessionIds: readonly string[];
  readonly ownerGeneration: number;
  readonly computerIdentity: string;
  readonly computer?: AttachmentComputer;
  readonly openComputer?: () => Promise<AttachmentComputer>;
  readonly assertComputerCurrent?: () => Promise<void>;
  readonly store?: ChatFilePreparationStore;
  readonly readOriginal?: (file: StoredChatFile, sourceSessionIds: readonly string[]) => Promise<Uint8Array | null>;
  readonly now?: () => number;
  readonly wait?: (milliseconds: number) => Promise<void>;
}

export interface ChatFilePreparationResult {
  readonly manifest: PreparedChatFile[];
  readonly failures: Array<{ readonly id: string; readonly code: AttachmentPreparationErrorCode }>;
}

/**
 * Materialize chat-attached files (the `upload-file:` PDF path) onto the session
 * computer, mirroring prepareAcceptedFileAttachments: a leased copy record proves
 * each byte-identical file, and only proven copies are ever shown to the model.
 * Unlike the att_ path, a failure degrades to prompt-only bytes rather than
 * failing the turn, so per-file failures are collected instead of thrown.
 */
export async function prepareUploadedChatFiles(input: PrepareUploadedChatFilesInput): Promise<ChatFilePreparationResult> {
  const startedAt = (input.now ?? Date.now)();
  const store = input.store ?? databaseStore;
  const sessionId = validIdentity(input.sessionId);
  const turnId = validIdentity(input.turnId);
  const lineage = [...new Set([...input.sourceSessionIds, sessionId])];
  const files = new Map<string, StoredChatFile>();
  for (const file of input.files) files.set(file.id, file);
  if (files.size === 0) return { manifest: [], failures: [] };
  let computer: AttachmentComputer;
  try {
    computer = input.computer ?? await input.openComputer?.() ?? failComputer();
  } catch (cause) {
    if (cause instanceof AttachmentPreparationError) throw cause;
    throw new AttachmentPreparationError("attachment_computer_unavailable");
  }

  const manifest: PreparedChatFile[] = [];
  const failures: Array<{ id: string; code: AttachmentPreparationErrorCode }> = [];
  for (const file of files.values()) {
    try {
      manifest.push(await prepareOne(input, store, computer, file, sessionId, turnId, lineage, startedAt));
    } catch (cause) {
      const error = cause instanceof AttachmentPreparationError ? cause : classifyComputerError(cause);
      failures.push({ id: file.id, code: error.code });
    }
    ensureBudget(startedAt, input.now ?? Date.now);
  }
  return { manifest, failures };
}

async function prepareOne(
  input: PrepareUploadedChatFilesInput,
  store: ChatFilePreparationStore,
  computer: AttachmentComputer,
  file: StoredChatFile,
  sessionId: string,
  turnId: string,
  lineage: readonly string[],
  startedAt: number
): Promise<PreparedChatFile> {
  const match = STORED_CHAT_FILE_ID.exec(file.id);
  if (match === null || !(file.bytes > 0)) throw new AttachmentPreparationError("attachment_unavailable");
  const sha256 = match[1]!.toLowerCase();
  const fileStartedAt = (input.now ?? Date.now)();
  const measured = <T>(stage: AttachmentStage, work: () => PromiseLike<T>) => measureAttachmentStage({
    orgId: input.scope.orgId, memberId: input.principalId, attachmentId: file.id, sessionId, turnId, stage, bytes: file.bytes
  }, work);
  ensureBudget(startedAt, input.now ?? Date.now);
  const filename = safeAttachmentFilename(file.filename ?? "attachment.pdf");
  const relativePath = `attachments/pdf_${sha256.slice(0, 16)}/${filename}`;
  const claimInput = {
    scope: input.scope, fileId: file.id, sessionId,
    ownerGeneration: String(input.ownerGeneration), computerIdentity: input.computerIdentity,
    relativePath, filename, mediaType: file.mediaType, bytes: file.bytes, digest: sha256,
    leaseMs: 60_000
  };
  for (let attempt = 0; attempt < TRANSIENT_RETRIES.length; attempt += 1) {
    if (TRANSIENT_RETRIES[attempt]! > 0) await (input.wait ?? delay)(TRANSIENT_RETRIES[attempt]!);
    ensureBudget(startedAt, input.now ?? Date.now);
    let claim: Awaited<ReturnType<ChatFilePreparationStore["claim"]>>;
    try {
      claim = await store.claim({
        ...claimInput,
        force: attempt > 0 && !(await measured("copy_presence", () => ensureChatFileDirectory(computer, relativePath)))
      });
    } catch {
      throw new AttachmentPreparationError("attachment_unavailable");
    }
    if (claim.kind === "busy") {
      if (attempt === TRANSIENT_RETRIES.length - 1) throw new AttachmentPreparationError("attachment_computer_unavailable");
      continue;
    }
    if (claim.kind === "ready") {
      const exists = await measured("copy_presence", () => ensureChatFileDirectory(computer, claim.copy.relativePath));
      if (exists) {
        await input.assertComputerCurrent?.();
        if (!(await store.review({ ...claimInput, leaseToken: claim.copy.leaseToken }))) {
          throw new AttachmentPreparationError("attachment_computer_unavailable");
        }
        captureFileAttachmentTelemetry({
          event: "file_copy_ready", orgId: input.scope.orgId, memberId: input.principalId, attachmentId: file.id,
          sessionId, turnId, bytes: file.bytes, durationMs: (input.now ?? Date.now)() - fileStartedAt,
          attempt, providerCategory: "session_computer"
        });
        return {
          id: file.id, filename, mediaType: file.mediaType, bytes: file.bytes,
          sha256, path: claim.copy.relativePath
        };
      }
      // A ready record whose file was removed can be safely repaired under a new lease.
      try { claim = await store.claim({ ...claimInput, force: true }); }
      catch { throw new AttachmentPreparationError("attachment_unavailable"); }
      if (claim.kind !== "claimed") {
        if (attempt === TRANSIENT_RETRIES.length - 1) throw new AttachmentPreparationError("attachment_computer_unavailable");
        continue;
      }
    }
    const lease = claim.copy;
    try {
      await measured("copy_presence", () => ensureChatFileDirectory(computer, relativePath));
      const existing = await computer.readBinaryFile({ path: relativePath });
      let bytes: Uint8Array;
      if (existing !== null) {
        bytes = existing;
        if (bytes.byteLength !== file.bytes || digestOf(bytes) !== sha256) {
          throw new AttachmentPreparationError("attachment_permission_denied");
        }
      } else {
        const readOriginal = input.readOriginal ?? ((target: StoredChatFile, sourceSessionIds: readonly string[]) =>
          loadUploadedChatFile({ orgId: input.scope.orgId, environment: input.scope.environment, sourceSessionIds, file: target }));
        // Only per-attempt ids have a staging location; pre-attempt ids live
        // under a finalized session already covered by the lineage.
        const staged = UPLOADED_CHAT_FILE_ID.test(file.id) ? [chatFileUploadStagingId(input.principalId, file.id)] : [];
        const original = await measured("original_read", () =>
          readOriginal(file, [...lineage, ...staged]));
        if (original === null) throw new AttachmentPreparationError("attachment_unavailable");
        bytes = original;
        if (bytes.byteLength !== file.bytes || digestOf(bytes) !== sha256) {
          throw new AttachmentPreparationError("attachment_integrity_mismatch");
        }
        await measured("copy_write", () => computer.writeBinaryFile({ path: relativePath, content: bytes }));
      }
      const readback = await measured("copy_verify", () => computer.readBinaryFile({ path: relativePath }));
      if (readback === null || readback.byteLength !== file.bytes || digestOf(readback) !== sha256) {
        throw new AttachmentPreparationError("attachment_integrity_mismatch");
      }
      await input.assertComputerCurrent?.();
      if (!(await store.complete({ ...claimInput, leaseToken: lease.leaseToken }))) {
        throw new AttachmentPreparationError("attachment_computer_unavailable");
      }
      captureFileAttachmentTelemetry({
        event: "file_copy_ready", orgId: input.scope.orgId, memberId: input.principalId, attachmentId: file.id,
        sessionId, turnId, bytes: file.bytes, durationMs: (input.now ?? Date.now)() - fileStartedAt,
        attempt, providerCategory: "session_computer"
      });
      return { id: file.id, filename, mediaType: file.mediaType, bytes: file.bytes, sha256, path: relativePath };
    } catch (cause) {
      const error = cause instanceof AttachmentPreparationError ? cause : classifyComputerError(cause);
      await store.fail({
        scope: input.scope, fileId: file.id, sessionId, leaseToken: lease.leaseToken, code: error.code
      }).catch(() => undefined);
      captureFileAttachmentTelemetry({
        event: "file_copy_failed", orgId: input.scope.orgId, memberId: input.principalId, attachmentId: file.id,
        sessionId, turnId, bytes: file.bytes, durationMs: (input.now ?? Date.now)() - startedAt,
        attempt, providerCategory: error.code === "attachment_unavailable" ? "tenant_database" : "session_computer",
        errorCode: error.code === "attachment_integrity_mismatch" ? "integrity_mismatch"
          : error.code === "attachment_permission_denied" ? "permission_denied"
            : error.code === "attachment_unavailable" ? "storage_unavailable" : "computer_unavailable"
      });
      if (error.code !== "attachment_computer_unavailable" || attempt === TRANSIENT_RETRIES.length - 1) throw error;
    }
  }
  throw new AttachmentPreparationError("attachment_computer_unavailable");
}

async function ensureChatFileDirectory(computer: AttachmentComputer, relativePath: string): Promise<boolean> {
  return ensureSafeAttachmentDirectory(computer, relativePath, CHAT_FILE_DIRECTORY);
}

function digestOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function classifyComputerError(_cause: unknown): AttachmentPreparationError {
  return new AttachmentPreparationError("attachment_computer_unavailable");
}

function failComputer(): never {
  throw new AttachmentPreparationError("attachment_computer_unavailable");
}

function failUnavailable(): never {
  throw new AttachmentPreparationError("attachment_unavailable");
}

function ensureBudget(startedAt: number, now: () => number): void {
  if (now() - startedAt > MAX_PREPARATION_MS) throw new AttachmentPreparationError("attachment_computer_unavailable");
}

function validIdentity(value: string): string {
  if (value.length === 0 || value.length > 256) throw new AttachmentPreparationError("attachment_unavailable");
  return value;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
