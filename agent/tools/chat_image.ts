import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import {
  GENERATED_CHAT_IMAGE_REFERENCE,
  loadGeneralChatImage,
  loadGeneratedChatImage,
  loadUploadedChatAttachment,
  UPLOADED_CHAT_ATTACHMENT_ID
} from "../lib/chat-attachments";
import { chatImageFailure } from "../lib/chat-images";
import { recognizeCachedImageText } from "../lib/cached-image-ocr";
import { measureAttachmentStage } from "../lib/file-upload-telemetry";
import {
  consoleEnvironment,
  getConsoleChatDraftSession,
  getConsoleChatSummary,
  getTrustedConsoleChatLineage
} from "../lib/console-store";
import { requireOrgCaller, withOrgScope } from "../lib/org";
import { isAttachmentId } from "../lib/file-upload-contract.ts";

const inputSchema = z.object({
  id: z.union([
    z.string().regex(/^(?:upload:[a-f0-9]{64}|image:[a-zA-Z0-9_:-]{1,128})$/),
    z.string().regex(/^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  ])
    .describe("The att_ id, upload: id or image: reference from this Puffle conversation."),
  copyToSandbox: z.boolean().optional().describe("Set true for an image edit, or for nonvisual inspection when the visual input and OCR text do not answer the question.")
});

/** Gives the model a durable user upload directly, without depending on a sandbox snapshot. */
export default defineTool({
  description:
    "Retrieve a durable user or Puffle-generated image in this conversation. Call this before answering about an attached image and again for a later edit. The result includes visual input and OCR text when readable; a successful retrieval does not prove the model saw pixels. Set copyToSandbox for an edit or nonvisual inspection when visual input and OCR are insufficient. Do not ask for a re-upload when an image id or reference exists.",
  inputSchema,
  async execute(input, ctx) {
    const caller = requireOrgCaller(ctx);
    const { orgId } = caller;
    return withOrgScope(ctx, async () => {
      const chat = await getTrustedConsoleChatLineage(orgId, ctx.session.id);
      const rawDraftKey = ctx.session.auth.initiator?.attributes.consoleDraftKey;
      const draftKey = typeof rawDraftKey === "string" ? rawDraftKey : undefined;
      if (chat === null && draftKey === undefined) {
        return { ok: false as const, reason: "This image is not available in this chat." };
      }
      try {
        const summary = chat === null || !UPLOADED_CHAT_ATTACHMENT_ID.test(input.id)
          ? null
          : await getConsoleChatSummary(orgId, chat.sessionId);
        const savedDraftKey = summary?.draftKey;
        const draftSessionId = savedDraftKey === undefined
          ? null
          : await getConsoleChatDraftSession(orgId, savedDraftKey);
        const sourceSessionIds = chat === null
          ? [ctx.session.id, draftKey].filter((value): value is string => typeof value === "string")
          : [...new Set([
            ...chat.priorSessionIds,
            chat.sessionId,
            ...(draftKey === undefined ? [] : [draftKey]),
            ...(savedDraftKey === undefined ? [] : [savedDraftKey]),
            ...(draftSessionId === null ? [] : [draftSessionId])
          ])];
        const source = { orgId, environment: chat?.environment ?? consoleEnvironment(), sourceSessionIds };
        const image = await measureAttachmentStage({ orgId, sessionId: ctx.session.id, attachmentId: input.id, stage: "image_load" }, async () => isAttachmentId(input.id)
          ? await loadGeneralChatImage({
            scope: { orgId, environment: source.environment, owner: {
              kind: caller.principalType === "service" ? "service" : "member", principalId: caller.principalId
            } },
            sourceSessionIds: chat === null ? [] : [...new Set([...chat.priorSessionIds, ctx.session.id])],
            attachmentId: input.id
          })
          : UPLOADED_CHAT_ATTACHMENT_ID.test(input.id)
            ? await loadUploadedChatAttachment({ ...source, attachmentId: input.id })
            : GENERATED_CHAT_IMAGE_REFERENCE.test(input.id)
              ? await loadGeneratedChatImage({ ...source, reference: input.id })
              : null);
        if (image === null) return { ok: false as const, reason: "This image is no longer available in this chat." };
        let sandboxPath: string | undefined;
        if (input.copyToSandbox === true) {
          let stage = "open";
          try {
            const sandbox = await ctx.getSandbox();
            const extension = image.mediaType === "image/jpeg" ? "jpg" : image.mediaType.slice("image/".length);
            const filename = input.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 150);
            sandboxPath = sandbox.resolvePath(`puffle-images/${filename}.${extension}`);
            stage = "write";
            await sandbox.writeBinaryFile({ path: sandboxPath, content: image.bytes });
            stage = "read";
            const copied = await sandbox.readBinaryFile({ path: sandboxPath });
            if (copied === null || !Buffer.from(copied).equals(Buffer.from(image.bytes))) {
              throw new Error("sandbox copy bytes differ from the image");
            }
            stage = "shell";
            const visible = await sandbox.run({
              command: 'test -f "$PUFFLE_IMAGE_PATH"',
              env: { PUFFLE_IMAGE_PATH: sandboxPath }
            });
            if (visible.exitCode !== 0) throw new Error("sandbox copy is not visible to the shell");
          } catch {
            console.warn("chat image sandbox copy failed", {
              sessionId: ctx.session.id,
              attachmentId: input.id,
              environment: consoleEnvironment(),
              stage
            });
            return { ok: false as const, reason: "The image was found but could not be copied into this computer. Try again." };
          }
        }
        let ocrText: string | null = null;
        try {
          ocrText = await recognizeCachedImageText({ orgId, environment: source.environment, bytes: image.bytes, sessionId: ctx.session.id });
        } catch (cause) {
          console.warn("chat image OCR failed", {
            sessionId: ctx.session.id,
            attachmentId: input.id,
            environment: consoleEnvironment(),
            ...chatImageFailure(cause)
          });
        }
        return {
          ok: true as const,
          imageBase64: Buffer.from(image.bytes).toString("base64"),
          mediaType: image.mediaType,
          ...(ocrText === null ? {} : { ocrText }),
          ...(sandboxPath === undefined ? {} : { sandboxPath })
        };
      } catch (cause) {
        console.warn("chat attachment read failed", {
          sessionId: ctx.session.id,
          attachmentId: input.id,
          environment: consoleEnvironment(),
          ...chatImageFailure(cause)
        });
        return { ok: false as const, reason: "The image is temporarily unavailable. Try again." };
      }
    });
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`The attached image could not be read: ${output.reason}`);
    return toolOutput.content([
      toolOutputPart.text(
        "The stored image was retrieved and attached as visual input. The model may still be unable to inspect its pixels." +
        (output.ocrText === undefined ? " No readable OCR text is available." : ` OCR from the same image: ${output.ocrText}`) +
        (output.sandboxPath === undefined ? "" : ` Working copy: ${output.sandboxPath}.`)
      ),
      toolOutputPart.file(output.imageBase64, { mediaType: output.mediaType })
    ]);
  }
});
