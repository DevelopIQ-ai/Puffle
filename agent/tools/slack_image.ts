import { callSlackApi } from "eve/channels/slack";
import { defineDynamic, defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import { recognizeImageText } from "../lib/image-ocr.ts";
import { requireOrgCaller, withOrgScope } from "../lib/org.ts";
import { readShowableImage } from "../lib/show-image.ts";
import { currentSlackThreadAccess } from "../lib/slack-thread-context.ts";
import { readSlackThreadImage } from "../lib/slack-thread-image.ts";

const inputSchema = z.object({
  messageTs: z.string().regex(/^\d{10,16}\.\d{6}$/).describe("The ts of a message in the current Slack thread that lists the image."),
  fileId: z.string().regex(/^F[A-Z0-9]{1,31}$/).describe("The fileId listed on that thread message."),
  copyToSandbox: z.boolean().optional().describe("Copy the image into the session computer when editing it or using it as a file is necessary.")
});

const extension = (mediaType: string) => mediaType === "image/jpeg" ? "jpg" : mediaType.slice("image/".length);

export const slackImageTool = defineTool({
  description:
    "Open one image listed on a message in the current verified Slack thread. Use the message ts and fileId from memory thread or the supplied thread background. This retrieves the actual image pixels and OCR text, including an image on the thread opener. If several images could match, ask which one. Set copyToSandbox only when you need a working file. Never ask for a re-upload while a matching fileId is available.",
  inputSchema,
  async execute(input, ctx) {
    requireOrgCaller(ctx);
    return withOrgScope(ctx, async () => {
      let access: Awaited<ReturnType<typeof currentSlackThreadAccess>>;
      try { access = await currentSlackThreadAccess(ctx); }
      catch { return { ok: false as const, reason: "The Slack thread is temporarily unavailable. Try again." }; }
      if (access === null) return { ok: false as const, reason: "There is no verified Slack thread for this turn." };
      const request = (operation: string, body: unknown) => callSlackApi({
        botToken: access.token, context: { teamId: access.teamId }, operation, body
      });
      const image = await readSlackThreadImage(request, (url) => fetch(url, {
        headers: { authorization: `Bearer ${access.token}` }, redirect: "manual", signal: AbortSignal.timeout(15_000)
      }), access.address, input.messageTs, input.fileId);
      if (!image.ok) return image;
      const validated = await readShowableImage({ readBinaryFile: async () => image.bytes },
        `slack-image.${extension(image.mediaType)}`);
      if (!validated.ok) return { ok: false as const, reason: "The Slack image bytes are invalid or incomplete." };
      let sandboxPath: string | undefined;
      if (input.copyToSandbox === true) {
        try {
          const sandbox = await ctx.getSandbox();
          sandboxPath = sandbox.resolvePath(`puffle-images/slack_${input.fileId}.${extension(validated.mediaType)}`);
          await sandbox.writeBinaryFile({ path: sandboxPath, content: image.bytes });
          const copied = await sandbox.readBinaryFile({ path: sandboxPath });
          if (copied === null || !Buffer.from(copied).equals(Buffer.from(image.bytes))) throw new Error("copy failed");
          const visible = await sandbox.run({ command: 'test -f "$PUFFLE_IMAGE_PATH"', env: { PUFFLE_IMAGE_PATH: sandboxPath } });
          if (visible.exitCode !== 0) throw new Error("copy is not visible to the shell");
        } catch {
          return { ok: false as const, reason: "The Slack image was found but could not be copied into this computer." };
        }
      }
      let ocrText: string | null = null;
      try { ocrText = await recognizeImageText(image.bytes); } catch { /* Pixels remain available when OCR fails. */ }
      return { ok: true as const, imageBase64: validated.imageBase64, mediaType: validated.mediaType,
        filename: image.filename, ...(ocrText === null ? {} : { ocrText }), ...(sandboxPath === undefined ? {} : { sandboxPath }) };
    });
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`The Slack image could not be opened: ${output.reason}`);
    return toolOutput.content([
      toolOutputPart.text(
        `${output.filename} from this Slack thread was retrieved as visual input.` +
        (output.ocrText === undefined ? " No readable OCR text is available." : ` OCR from the image: ${output.ocrText}`) +
        (output.sandboxPath === undefined ? "" : ` Working copy: ${output.sandboxPath}.`)
      ),
      toolOutputPart.file(output.imageBase64, { mediaType: output.mediaType })
    ]);
  }
});

/** A Slack-thread image only exists on a Slack turn; other channels never
 * mount the tool, keeping its schema out of their prompt. */
export default defineDynamic((ctx) => {
      if (ctx.session.auth.current?.authenticator !== "slack-webhook") return null;
      return slackImageTool;
    });
