import type { ComposerAttachment } from "./eve-chat";
import { withoutAttachedFileMarkers } from "./chat-file-attachments";

export interface StoredChatImageAttachment {
  readonly id: string;
  readonly filename?: string;
  readonly mediaType: string;
}

const OPEN = "<puffle-image";
const MARKER = /<puffle-image id="(upload:[a-f0-9]{64})" media-type="(image\/(?:png|jpeg|gif|webp))"(?: filename="([^"]*)")?>\nUse chat_image with this id before answering about this image\.\n<\/puffle-image>/gu;

export function storedChatImageMarker(image: StoredChatImageAttachment): string {
  const filename = image.filename === undefined ? "" : ` filename="${encodeURIComponent(image.filename)}"`;
  return `${OPEN} id="${image.id}" media-type="${image.mediaType}"${filename}>\n` +
    "Use chat_image with this id before answering about this image.\n</puffle-image>";
}

export function attachmentMessage(text: string, images: readonly StoredChatImageAttachment[]): string {
  if (images.length === 0) return text;
  return [text, ...images.map(storedChatImageMarker)].filter((part) => part.length > 0).join("\n\n");
}

export function attachedImagesInMessage(text: string): readonly StoredChatImageAttachment[] {
  const images: StoredChatImageAttachment[] = [];
  for (const match of text.matchAll(MARKER)) {
    const id = match[1];
    const mediaType = match[2];
    if (id === undefined || mediaType === undefined) continue;
    const rawFilename = match[3];
    let filename: string | undefined;
    if (rawFilename !== undefined) {
      try {
        filename = decodeURIComponent(rawFilename);
      } catch {
        continue;
      }
    }
    images.push({ id, mediaType, ...(filename === undefined ? {} : { filename }) });
  }
  return images;
}

export function userMessageWithoutAttachedImageMarkers(text: string): string {
  return withoutAttachedFileMarkers(text.replace(MARKER, "")).replace(/\n{3,}/gu, "\n\n").trim();
}

export function imageComposerAttachments(attachments: readonly ComposerAttachment[]): readonly ComposerAttachment[] {
  return attachments.filter((attachment) => attachment.mediaType.startsWith("image/") && !generalUploadBacked(attachment));
}

export function nonImageComposerAttachments(attachments: readonly ComposerAttachment[]): readonly ComposerAttachment[] {
  return attachments.filter((attachment) => !attachment.mediaType.startsWith("image/") || generalUploadBacked(attachment));
}

function generalUploadBacked(attachment: ComposerAttachment): boolean {
  return attachment.generalFileUpload !== undefined || attachment.storedGeneralFile !== undefined || attachment.storedDriveFile !== undefined;
}
