import { Buffer } from "node:buffer";
import { SHOWN_IMAGE_BYTE_LIMIT } from "../../../../agent/lib/show-image";
import { uploadedChatImages } from "../../../../agent/lib/uploaded-chat-images";
import type { TranscriptEventSource } from "../../../../agent/lib/transcript-turn-backfill";
import type { IndexedProjectionEvent, ProjectionEvent } from "../../../../agent/lib/transcript-turn-projection";

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(SHOWN_IMAGE_BYTE_LIMIT / 3) * 4;
const MAX_TURN_EVENTS = 1_000;
const MAX_TURN_BYTES = 16 * 1024 * 1024;

export interface TranscriptImage {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

/** Finds one uploaded image or image tool result without exposing other message or tool content. */
export function imageFromTranscriptEvents(
  events: readonly ProjectionEvent[],
  turnId: string,
  callId: string
): TranscriptImage | null {
  for (const event of events) {
    if (callId.startsWith("upload:")) {
      if (event.type !== "message.received") continue;
      const data = record(event.data);
      if (data?.turnId !== turnId || !Array.isArray(data.parts)) continue;
      const image = uploadedChatImages(data.parts).find((image) => image.callId === callId);
      if (image !== undefined) return { bytes: image.bytes, mediaType: image.mediaType };
      continue;
    }
    if (event.type !== "action.result") continue;
    const data = record(event.data);
    if (data?.turnId !== turnId) continue;
    const result = record(data?.result);
    if (result?.callId !== callId) continue;
    const output = result.toolName === "show_image"
      ? record(result.output)
      : result.toolName === "browser"
        ? record(record(result.output)?.screenshot)
        : result.toolName === "computer"
          ? record(result.output)
          : undefined;
    if (output === undefined) continue;
    const imageBase64 = result.toolName === "browser" ? output.base64
      : result.toolName === "computer" ? output.screenshotBase64 : output.imageBase64;
    const mediaType = output.mediaType;
    if (typeof imageBase64 !== "string" || typeof mediaType !== "string" || !IMAGE_TYPES.has(mediaType)) {
      return null;
    }
    if (
      imageBase64.length > MAX_IMAGE_BASE64_LENGTH
      || imageBase64.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/u.test(imageBase64)
    ) return null;
    const bytes = Buffer.from(imageBase64, "base64");
    if (
      bytes.byteLength === 0
      || bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT
      || bytes.toString("base64") !== imageBase64
    ) return null;
    return { bytes, mediaType };
  }
  return null;
}

export async function readTranscriptImage(input: {
  readonly source: TranscriptEventSource;
  readonly sourceSessionId: string;
  readonly sourceStartIndex: number | null;
  readonly sourceEndIndex: number | null;
  readonly turnId: string;
  readonly callId: string;
}): Promise<TranscriptImage | null> {
  if (input.sourceStartIndex === null || input.sourceEndIndex === null) return null;
  if (input.sourceEndIndex < input.sourceStartIndex) return null;
  let nextEventIndex = input.sourceStartIndex;
  while (nextEventIndex <= input.sourceEndIndex) {
    const slice = await input.source.readSlice({
      sourceSessionId: input.sourceSessionId,
      startIndex: nextEventIndex,
      capturedTailIndex: input.sourceEndIndex,
      maxEvents: Math.min(MAX_TURN_EVENTS, input.sourceEndIndex - nextEventIndex + 1),
      maxBytes: MAX_TURN_BYTES
    });
    const image = imageFromTranscriptEntries(slice.events, input.turnId, input.callId);
    if (image !== null) return image;
    if (slice.nextEventIndex <= nextEventIndex) return null;
    nextEventIndex = slice.nextEventIndex;
  }
  return null;
}

function imageFromTranscriptEntries(
  entries: readonly IndexedProjectionEvent[],
  turnId: string,
  callId: string
): TranscriptImage | null {
  for (const entry of entries) {
    const image = imageFromTranscriptEvents([entry.event], turnId, callId);
    if (image !== null) return image;
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
