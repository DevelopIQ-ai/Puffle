import { chatImageStorageConfigured, loadChatImage } from "../../../../../../../../../../../agent/lib/chat-images";
import { withPublishedChat } from "@/lib/server/published-chat";

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Uploads have their own routes; uploaded file chunks are never public. */
const UPLOAD_TURNS = new Set(["uploaded-attachment", "uploaded-file-chunk"]);
const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });

/** An image saved with a published chat. Only stored images are served; nothing is replayed for a public reader. */
export async function GET(_request: Request, { params }: {
  params: Promise<{ sessionId: string; sourceSessionId: string; turnId: string; callId: string }>;
}) {
  const { sessionId, sourceSessionId, turnId, callId } = await params;
  if (![sessionId, sourceSessionId, turnId, callId].every((value) => ID.test(value)) || UPLOAD_TURNS.has(turnId)) return notFound();
  if (!chatImageStorageConfigured()) return notFound();
  const image = await withPublishedChat(sessionId, async ({ orgId, chat }) => {
    if (![...chat.priorSessionIds, chat.sessionId].includes(sourceSessionId)) return null;
    return loadChatImage({ orgId, environment: chat.environment, sourceSessionId, turnId, callId }).catch(() => null);
  });
  if (image === null || !IMAGE_TYPES.has(image.mediaType)) return notFound();
  return new Response(image.bytes as BodyInit, {
    headers: {
      "cache-control": "no-store",
      "content-length": String(image.bytes.byteLength),
      "content-type": image.mediaType,
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex"
    }
  });
}
