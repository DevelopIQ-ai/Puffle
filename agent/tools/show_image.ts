import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import { requireOrgCaller, withOrgScope } from "../lib/org";
import {
  chatImageFailure, chatImageStorageConfigured, restorableChatImagePath, saveChatImage
} from "../lib/chat-images";
import { consoleEnvironment } from "../lib/console-store";
import { recordPostHogImageOutput } from "../lib/posthog-tool-media";
import { readShowableImage, SHOWABLE_IMAGE_TYPES, SHOWN_IMAGE_BYTE_LIMIT } from "../lib/show-image";

const inputSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(1000)
    .describe("Path to the image in your sandbox. A relative path resolves from /workspace."),
  caption: z
    .string()
    .max(300)
    .optional()
    .describe("One line saying what the image shows, drawn beside it in the chat.")
});

const MEGABYTES = 1024 * 1024;

/**
 * An image made in the sandbox, put in the chat.
 *
 * A chart written to a file is the answer to "show me a graph", and until this
 * existed there was no way for one to reach the person who asked. The file sits
 * on a machine they cannot see, and the only bytes that reached a transcript
 * were the desktop's own, so a turn that wanted to show a picture opened it on
 * the desktop and screenshotted it: a second thing to go wrong in front of an
 * image that was already finished, and when it did go wrong the chat carried an
 * empty browser window while the reply said "there it is".
 *
 * The bytes go into the turn's result, which is durable, so the image stays in
 * the chat for as long as the chat does rather than for as long as a sandbox.
 */
export default defineTool({
  description:
    `Show an image from your sandbox to the user in the chat. This is the only way something you made, a chart, a diagram, a rendered page, becomes something they can see: write the file in your sandbox, then call this with its path. Types are ${SHOWABLE_IMAGE_TYPES.join(", ")}, up to ${String(Math.floor(SHOWN_IMAGE_BYTE_LIMIT / MEGABYTES))}MB. Never open a file on the computer desktop in order to show it, and never say you showed an image unless this returned ok for it.`,
  inputSchema,
  async execute(input, ctx) {
    // Verify before reading sandbox bytes, then publish under the same org.
    requireOrgCaller(ctx);
    const sandbox = await ctx.getSandbox();
    const image = await readShowableImage(sandbox, input.path);
    if (!image.ok) return image;
    if (chatImageStorageConfigured()) {
      try {
        if (!ctx.callId || !ctx.session.turn?.id) throw new Error("image call identity missing");
        const sandboxPath = restorableChatImagePath(image.path, sandbox.resolvePath?.(""));
        await withOrgScope(ctx, async ({ orgId }) => saveChatImage({
          orgId, environment: consoleEnvironment(), sourceSessionId: ctx.session.id,
          turnId: ctx.session.turn!.id, callId: ctx.callId!
        }, {
          bytes: Buffer.from(image.imageBase64, "base64"), mediaType: image.mediaType,
          ...(sandboxPath === undefined ? {} : { sandboxPath })
        }));
      } catch (cause) {
        console.warn("chat image save failed", { sessionId: ctx.session.id, callId: ctx.callId, ...chatImageFailure(cause) });
        return { ok: false as const, reason: "The image could not be saved. Retry showing it." };
      }
    }
    const output = { ...image, caption: input.caption ?? null, imageReference: `image:${ctx.callId}` };
    recordPostHogImageOutput(output);
    return output;
  },
  /**
   * The model already knows what it drew, and base64 in the prompt would only be
   * read as text, so it is told the image landed and the bytes go to the chat.
   * A refusal is the one thing it does need to read.
   */
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`Nothing was shown: ${output.reason}`);
    return toolOutput.content([
      toolOutputPart.text(
        `${output.filename} (${output.mediaType}, ${String(output.bytes)} bytes) was displayed to the user ` +
          `in the chat. This does not confirm that you can inspect its pixels. Describe only what you ` +
          `actually inspected or otherwise verified. For a later edit, use chat_image with ${output.imageReference}.`
      )
    ]);
  }
});
