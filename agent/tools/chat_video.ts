import { defineTool, toolOutput, toolOutputPart } from "eve/tools";
import { z } from "zod";
import {
  getChatVideoAnalysis,
  getFileAttachmentCopy,
  getFileUpload,
  sessionComputerOwner,
  writeChatVideoAnalysis
} from "@puffle/memory";
import {
  analyzeVideo,
  ChatVideoError,
  VIDEO_ANALYSIS_VERSION,
  VIDEO_MEDIA_TYPES,
  type VideoComputer
} from "../lib/chat-video";
import { chatImageFailure } from "../lib/chat-images";
import { consoleEnvironment, getTrustedConsoleChatLineage } from "../lib/console-store";
import { measureAttachmentStage } from "../lib/file-upload-telemetry";
import { requireOrgCaller, withOrgScope } from "../lib/org";
import { sessionComputerIdentity } from "../lib/sandbox-scope";

const inputSchema = z.object({
  id: z.string()
    .regex(/^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    .describe("The general attachment id of an uploaded video in this conversation."),
  atSeconds: z.number().min(0).optional()
    .describe("Optional video timestamp in seconds. When given, one frame near that moment is returned instead of the summary set.")
});

function audioNote(hasAudio: boolean): string {
  return hasAudio
    ? " The video has an audio track, but spoken content is not available to you yet, so answer about the visuals only."
    : " The video has no audio track.";
}

/**
 * Reads an uploaded video as JPEG frames sampled on the session computer. The
 * attachment's verified copy is already on that computer, so the tool never
 * moves bytes; it only resolves the same copy the admission hook prepared.
 */
export default defineTool({
  description:
    "Inspect an uploaded MP4 or WebM video in this conversation. Returns evenly sampled frames with their timestamps (or one frame near atSeconds), so you can answer what happens visually. The video's audio is not available: never claim to have heard it. Call before answering about an attached video, and again with atSeconds for a specific moment.",
  inputSchema,
  async execute(input, ctx) {
    const caller = requireOrgCaller(ctx);
    const { orgId } = caller;
    return withOrgScope(ctx, async () => {
      const sessionId = ctx.session.id;
      const chat = await getTrustedConsoleChatLineage(orgId, sessionId);
      if (chat === null) {
        return { ok: false as const, reason: "This video is not available in this chat." };
      }
      const scope = {
        orgId,
        environment: chat.environment ?? consoleEnvironment(),
        owner: {
          kind: caller.principalType === "service" ? "service" as const : "member" as const,
          principalId: caller.principalId
        }
      };
      const sourceSessionIds = [...new Set([...chat.priorSessionIds, sessionId])];
      try {
        const [file, copy, owner] = await Promise.all([
          getFileUpload(scope, input.id, sourceSessionIds),
          getFileAttachmentCopy(scope, input.id, sessionId),
          sessionComputerOwner(sessionId)
        ]);
        if (file === null || file.state !== "uploaded") {
          return { ok: false as const, reason: "This video is not available in this chat." };
        }
        if (!VIDEO_MEDIA_TYPES.has(file.mediaType as never)) {
          return { ok: false as const, reason: `This attachment is a ${file.mediaType} file, not a video.` };
        }
        if (owner === null || owner.tenantId !== orgId) {
          return { ok: false as const, reason: "The video could not be opened on this computer. Try again." };
        }
        if (copy === null || copy.state === "copying") {
          return { ok: false as const, reason: "The video is still being prepared. Try again in a moment." };
        }
        if (copy.state !== "ready") {
          return { ok: false as const, reason: "The video could not be prepared on this computer. Try sending it again." };
        }
        const identity = sessionComputerIdentity(orgId, sessionId, owner.generation);
        if (copy.ownerGeneration !== String(owner.generation) || copy.computerIdentity !== identity.machineKey) {
          return { ok: false as const, reason: "The video could not be opened on this computer. Try again." };
        }
        const sandbox = await ctx.getSandbox() as VideoComputer;
        const cacheKey = { orgId, environment: scope.environment, digest: file.sha256, version: VIDEO_ANALYSIS_VERSION };
        const cached = input.atSeconds === undefined ? await getChatVideoAnalysis(cacheKey) : null;
        const analysis = await analyzeVideo(sandbox, copy.relativePath, {
          atSeconds: input.atSeconds,
          digest: file.sha256,
          measure: async (stage, work) => await measureAttachmentStage(
            { orgId, sessionId, attachmentId: input.id, stage, ...(cached === null ? {} : { cacheHit: true }) }, work
          ),
          probe: cached === null ? undefined : {
            mediaType: cached.mediaType,
            durationSeconds: cached.durationMs / 1000,
            hasAudio: cached.hasAudio
          }
        });
        if (cached === null && input.atSeconds === undefined) {
          await writeChatVideoAnalysis({
            ...cacheKey,
            mediaType: analysis.probe.mediaType,
            durationMs: Math.round(analysis.probe.durationSeconds * 1000),
            hasAudio: analysis.probe.hasAudio,
            frameTimes: analysis.frames.map((frame) => frame.atSeconds),
            transcriptStatus: analysis.probe.hasAudio ? "unavailable" : "none"
          });
        }
        return {
          ok: true as const,
          durationSeconds: analysis.probe.durationSeconds,
          hasAudio: analysis.probe.hasAudio,
          mediaType: analysis.probe.mediaType,
          frames: analysis.frames.map((frame) => ({
            atSeconds: frame.atSeconds,
            jpegBase64: Buffer.from(frame.bytes).toString("base64")
          }))
        };
      } catch (cause) {
        if (cause instanceof ChatVideoError) {
          return { ok: false as const, reason: cause.message };
        }
        console.warn("chat video inspection failed", {
          sessionId,
          attachmentId: input.id,
          environment: scope.environment,
          ...chatImageFailure(cause)
        });
        return { ok: false as const, reason: "The video is temporarily unavailable. Try again." };
      }
    });
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`The attached video could not be inspected: ${output.reason}`);
    const stamps = output.frames.map((frame) => `${frame.atSeconds}s`).join(", ");
    const single = output.frames.length === 1;
    return toolOutput.content([
      toolOutputPart.text(
        (single
          ? `A frame near ${stamps} from the ${output.durationSeconds.toFixed(1)}s video is attached as visual input.`
          : `${output.frames.length} frames from the ${output.durationSeconds.toFixed(1)}s video, sampled at ${stamps}, are attached as visual input. Describe only what these frames show; events between samples are not visible.`) +
        audioNote(output.hasAudio)
      ),
      ...output.frames.map((frame) => toolOutputPart.file(frame.jpegBase64, { mediaType: "image/jpeg" as const }))
    ]);
  }
});
