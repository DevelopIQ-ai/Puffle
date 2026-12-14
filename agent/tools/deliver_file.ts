import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import { chatArtifactFailure, chatArtifactStorageConfigured, saveChatArtifact } from "../lib/chat-artifacts";
import { readDeliverableFile } from "../lib/deliver-file";
import { consoleEnvironment } from "../lib/console-store";
import { requireOrgCaller, withOrgScope } from "../lib/org";

const inputSchema = z.object({
  path: z.string().min(1).max(1000).describe("Path to the finished file in your sandbox. A relative path resolves from /workspace."),
  filename: z.string().min(1).max(255).optional().describe("Optional download filename. Use only to give the file a clearer name.")
});

export default defineTool({
  description:
    "Deliver a finished sandbox file as a Download button in this chat. Use this for images, GIFs, spreadsheets, PDFs, CSVs, archives, and any other file the person should receive. On an agent run, up to the first 10 files delivered here are also attached to the run's destination deliveries, so call it for every file a destination such as Slack should get. Call it only after the file is complete. Never give a sandbox path or sandbox: link to a person, and never say a file is available unless this returns ok. Files are limited to 25MB.",
  inputSchema,
  async execute(input, ctx) {
    requireOrgCaller(ctx);
    if (!chatArtifactStorageConfigured()) {
      return { ok: false as const, reason: "File delivery is temporarily unavailable. Give the result in chat instead." };
    }
    const sandbox = await ctx.getSandbox();
    const artifact = await readDeliverableFile(sandbox, input.path, input.filename);
    if (!artifact.ok) return artifact;
    try {
      if (!ctx.callId || !ctx.session.turn?.id) throw new Error("artifact call identity missing");
      await withOrgScope(ctx, async ({ orgId }) => saveChatArtifact({
        orgId,
        environment: consoleEnvironment(),
        sourceSessionId: ctx.session.id,
        turnId: ctx.session.turn!.id,
        callId: ctx.callId!
      }, artifact));
    } catch (cause) {
      console.warn("chat artifact save failed", { sessionId: ctx.session.id, callId: ctx.callId, ...chatArtifactFailure(cause) });
      return { ok: false as const, reason: "The file could not be saved. Retry delivering it." };
    }
    return {
      ok: true as const,
      filename: artifact.filename,
      mediaType: artifact.mediaType,
      bytes: artifact.bytes.byteLength,
      downloadUrl: `/api/chats/${encodeURIComponent(ctx.session.id)}/artifacts/${[
        ctx.session.id, ctx.session.turn!.id, ctx.callId
      ].map(encodeURIComponent).join("/")}`
    };
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`Nothing was delivered: ${output.reason}`);
    return toolOutput.content([
      toolOutputPart.text(
        `${output.filename} (${output.mediaType}, ${String(output.bytes)} bytes) is now attached to the chat with a Download button. ` +
        "Tell the user it is ready, but do not give them a sandbox path or invent another download link."
      )
    ]);
  }
});
