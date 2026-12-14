import { loadUploadedChatAttachment } from "../../../../../../../../../agent/lib/chat-attachments";
import { publishedUploadSources, withPublishedChat } from "@/lib/server/published-chat";

const ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const ATTACHMENT_ID = /^upload:[a-f0-9]{64}$/;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const notFound = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });

/** An image a person uploaded into a published chat. Only images are served. */
export async function GET(_request: Request, { params }: {
  params: Promise<{ sessionId: string; attachmentId: string }>;
}) {
  const { sessionId, attachmentId } = await params;
  if (!ID.test(sessionId) || !ATTACHMENT_ID.test(attachmentId)) return notFound();
  const image = await withPublishedChat(sessionId, async (published) => loadUploadedChatAttachment({
    orgId: published.orgId,
    environment: published.chat.environment,
    sourceSessionIds: await publishedUploadSources(published),
    attachmentId
  }).catch(() => null));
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
