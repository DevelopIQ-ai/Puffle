import type { SlackApiResponse } from "eve/channels/slack";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image.ts";
import type { SlackThreadAddress } from "./slack-thread-context.ts";

const TIMESTAMP = /^\d{10,16}\.\d{6}$/;
const FILE_ID = /^F[A-Z0-9]{1,31}$/;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const extension = (mediaType: string) => mediaType === "image/jpeg" ? "jpg" : mediaType.slice("image/".length);

type Request = (operation: string, body: unknown) => Promise<SlackApiResponse>;
type Download = (url: string) => Promise<Response>;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function safeSlackImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.port ||
      url.href !== `${url.origin}${url.pathname}${url.search}${url.hash}`) return null;
    if (url.hostname === "files.slack.com" && url.pathname.startsWith("/files-pri/")) return url.toString();
    if (url.hostname === "slack.com" && url.pathname.startsWith("/files-pri/")) return url.toString();
    return null;
  } catch {
    return null;
  }
}

async function boundedBytes(response: Response): Promise<Uint8Array | null> {
  if (!response.ok || response.redirected || response.status !== 200) return null;
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > SHOWN_IMAGE_BYTE_LIMIT) return null;
  if (response.body === null) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > SHOWN_IMAGE_BYTE_LIMIT) return null;
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Resolve only a file listed on one message in the verified current Slack thread. */
export async function readSlackThreadImage(
  request: Request, download: Download, address: SlackThreadAddress, messageTs: string, fileId: string
): Promise<{ ok: true; bytes: Uint8Array; filename: string; mediaType: string } | { ok: false; reason: string }> {
  if (!TIMESTAMP.test(messageTs) || !FILE_ID.test(fileId) || messageTs < address.threadTs) {
    return { ok: false, reason: "That image is not attached to this Slack thread message." };
  }
  try {
    const reply = await request("conversations.replies", {
      channel: address.channelId, ts: address.threadTs, oldest: messageTs, latest: messageTs, inclusive: true, limit: 15
    });
    if (reply.ok !== true || !Array.isArray(reply.messages)) return { ok: false, reason: "The Slack thread could not be read." };
    const message = reply.messages.find((item) => record(item) && item.ts === messageTs
      && (messageTs === address.threadTs || item.thread_ts === address.threadTs));
    if (!record(message) || !Array.isArray(message.files)
      || !message.files.some((item) => record(item) && item.id === fileId)) {
      return { ok: false, reason: "That image is not attached to this Slack thread message." };
    }
    const info = await request("files.info", { file: fileId });
    const file = record(info.file) ? info.file : null;
    if (info.ok !== true || file?.id !== fileId) return { ok: false, reason: "The Slack image could not be opened." };
    if (typeof file.mimetype !== "string" || !IMAGE_TYPES.has(file.mimetype)) {
      return { ok: false, reason: "This Slack attachment is not a supported image." };
    }
    if (typeof file.size === "number" && file.size > SHOWN_IMAGE_BYTE_LIMIT) {
      return { ok: false, reason: "This Slack image is too large to inspect here." };
    }
    const url = safeSlackImageUrl(file.url_private);
    if (url === null) return { ok: false, reason: "Slack did not provide a safe image download address." };
    const response = await download(url);
    const bytes = await boundedBytes(response);
    if (bytes === null || bytes.byteLength === 0) return { ok: false, reason: "The Slack image could not be downloaded." };
    const filename = typeof file.name === "string" ? file.name.split(/[\\/]/u).at(-1)?.slice(0, 200) : undefined;
    return { ok: true, bytes, filename: filename || `${fileId}.${extension(file.mimetype)}`, mediaType: file.mimetype };
  } catch {
    return { ok: false, reason: "The Slack image is temporarily unavailable. Try again." };
  }
}
