import { acknowledgeCleanedChatImageBlob, findChatImageByCallId, getChatImage, listFileAttachmentUploads, removeUnclaimedUploadedChatImages, type FileUploadScope } from "@puffle/memory";
import { chatImageStorageConfigured, loadChatImage, saveChatImage } from "./chat-images";
import { signedBlobRequest } from "./drive-blobs.ts";
import { isAttachmentId } from "./file-upload-contract.ts";
import { readUploadedFile } from "./file-upload-storage.ts";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image.ts";

/** A separate turn namespace keeps user-owned uploads out of sandbox restore. */
export const UPLOADED_CHAT_ATTACHMENT_TURN = "uploaded-attachment";
export const UPLOADED_CHAT_ATTACHMENT_ID = /^upload:[a-f0-9]{64}$/;
export const GENERATED_CHAT_IMAGE_REFERENCE = /^image:([a-zA-Z0-9_:-]{1,128})$/;

export function isUploadedChatAttachmentId(value: string): boolean {
  return UPLOADED_CHAT_ATTACHMENT_ID.test(value);
}

/** General uploads must be bound to this chat, even when the caller owns the file. */
export async function loadGeneralChatImage(input: {
  readonly scope: FileUploadScope;
  readonly sourceSessionIds: readonly string[];
  readonly attachmentId: string;
}): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  if (!isAttachmentId(input.attachmentId)) return null;
  const files = await listFileAttachmentUploads(input.scope, input.sourceSessionIds);
  const file = files.find(({ id }) => id === input.attachmentId);
  if (file === undefined || file.bytes === 0 || file.bytes > SHOWN_IMAGE_BYTE_LIMIT
    || !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mediaType)) return null;
  const bytes = await readUploadedFile(input.scope, file.id, undefined, input.sourceSessionIds);
  return { bytes, mediaType: file.mediaType };
}

export async function saveUploadedChatAttachment(input: {
  readonly orgId: string;
  readonly environment: string;
  /** A draft key before the first turn, then the durable Eve session id. */
  readonly sourceSessionId: string;
  readonly attachmentId: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}): Promise<void> {
  if (!isUploadedChatAttachmentId(input.attachmentId)) throw new Error("invalid uploaded chat attachment id");
  await saveChatImage({
    orgId: input.orgId,
    environment: input.environment,
    sourceSessionId: input.sourceSessionId,
    turnId: UPLOADED_CHAT_ATTACHMENT_TURN,
    callId: input.attachmentId
  }, { bytes: input.bytes, mediaType: input.mediaType });
}

/** Cleans up a refused first-send draft without touching images owned by a chat. */
export async function discardUnclaimedUploadedChatAttachments(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly draftKey: string;
  readonly principalId: string;
}): Promise<boolean> {
  const objectKeys = await removeUnclaimedUploadedChatImages(input);
  if (objectKeys === null) return false;
  const results = await Promise.allSettled(objectKeys.map(async (objectKey) => {
    const response = await signedBlobRequest("DELETE", objectKey, undefined, undefined, "chat-image");
    await response.body?.cancel();
    if (!response.ok) throw new Error(`chat attachment cleanup failed: ${response.status}`);
    await acknowledgeCleanedChatImageBlob({
      orgId: input.orgId, environment: input.environment, draftKey: input.draftKey, objectKey
    });
  }));
  const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failure !== undefined) throw failure.reason;
  return true;
}

/**
 * A user upload is available only while its original session is in this
 * conversation's trusted lineage. It never becomes a sandbox file.
 */
export async function loadUploadedChatAttachment(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly attachmentId: string;
}): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  if (!isUploadedChatAttachmentId(input.attachmentId) || !chatImageStorageConfigured()) return null;
  for (const sourceSessionId of input.sourceSessionIds) {
    const identity = {
      orgId: input.orgId,
      environment: input.environment,
      sourceSessionId,
      turnId: UPLOADED_CHAT_ATTACHMENT_TURN,
      callId: input.attachmentId
    };
    // Avoid signing a blob request when the reference does not belong to this
    // conversation. This is also what lets an old asset remain harmless after
    // a chat rolls over to a new Eve session.
    if (await getChatImage(identity) === null) continue;
    return await loadChatImage(identity);
  }
  return null;
}

/** Resolves a Puffle-generated image reference from the same trusted chat lineage. */
export async function loadGeneratedChatImage(input: {
  readonly orgId: string;
  readonly environment: string;
  readonly sourceSessionIds: readonly string[];
  readonly reference: string;
}): Promise<{ bytes: Uint8Array; mediaType: string } | null> {
  const match = GENERATED_CHAT_IMAGE_REFERENCE.exec(input.reference);
  if (match?.[1] === undefined || !chatImageStorageConfigured()) return null;
  const image = await findChatImageByCallId({
    orgId: input.orgId,
    environment: input.environment,
    sourceSessionIds: input.sourceSessionIds,
    callId: match[1]
  });
  if (image === null) return null;
  return await loadChatImage(image);
}
