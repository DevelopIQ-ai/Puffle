import { defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import { chatArtifactFailure, chatArtifactStorageConfigured, downloadChatArtifact } from "../lib/chat-artifacts";
import { consoleEnvironment } from "../lib/console-store";
import { listRestorableChatArtifacts } from "../lib/restorable-chat-files";
import { requireOrgCaller, withOrgScope } from "../lib/org";

const inputSchema = z.object({
  filename: z.string().min(1).max(255).optional().describe("The delivered file's name. Omit to list the files this chat has delivered.")
});

/** Newest last, so a listing shows what the most recent runs left. */
const LISTED_FILES = 20;

/**
 * A file delivered with deliver_file is kept with the chat, while the session
 * computer is deleted after it sits idle. An agent that carries a file from one
 * run to the next (a baseline, a previous export) copies it back from here.
 * The files are this chat's own: the listing is scoped to the verified
 * organization and verified chat lineage, never a name or id the model supplies.
 */
export default defineTool({
  description:
    "Copy a file this chat delivered earlier with deliver_file back into the computer's working directory, and get its path, for example the previous run's baseline that an agent compares against. The computer is deleted when idle, so a file from an earlier run is only on it after this. Omit filename to list the delivered files, newest last. Only this chat's own delivered files are available.",
  inputSchema,
  async execute(input, ctx) {
    requireOrgCaller(ctx);
    if (!chatArtifactStorageConfigured()) return { ok: false as const, reason: "Delivered files are temporarily unavailable." };
    return withOrgScope(ctx, async ({ orgId }) => {
      let artifacts: Awaited<ReturnType<typeof listRestorableChatArtifacts>>;
      try {
        artifacts = await listRestorableChatArtifacts({ orgId, environment: consoleEnvironment(), sessionId: ctx.session.id });
      } catch (cause) {
        console.warn("restore_file listing failed", { sessionId: ctx.session.id, ...chatArtifactFailure(cause) });
        return { ok: false as const, reason: "The delivered files could not be listed. Try again." };
      }
      const listed = artifacts.slice(-LISTED_FILES).map(artifact => ({ filename: artifact.filename, bytes: artifact.bytes }));
      if (input.filename === undefined) return { ok: true as const, files: listed };
      const artifact = [...artifacts].reverse().find(candidate => candidate.filename === input.filename);
      if (artifact === undefined) {
        return { ok: false as const, reason: `This chat has not delivered a file named ${input.filename}.`, files: listed };
      }
      try {
        const bytes = await downloadChatArtifact(artifact);
        const sandbox = await ctx.getSandbox();
        const path = sandbox.resolvePath(`/workspace/${artifact.filename}`);
        await sandbox.writeBinaryFile({ path, content: bytes });
        return { ok: true as const, path, filename: artifact.filename, bytes: bytes.byteLength };
      } catch (cause) {
        console.warn("restore_file copy failed", { sessionId: ctx.session.id, callId: artifact.callId, ...chatArtifactFailure(cause) });
        return { ok: false as const, reason: "The file could not be copied into the computer. Try again." };
      }
    });
  },
  toModelOutput(output) {
    if (!output.ok) {
      const names = "files" in output ? output.files?.map(file => file.filename).join(", ") : undefined;
      return toolOutput.text(`Nothing was restored: ${output.reason}${names ? ` Delivered files: ${names}.` : ""}`);
    }
    if ("path" in output) return toolOutput.text(`${output.filename} (${String(output.bytes)} bytes) is restored at ${output.path}.`);
    const files = output.files ?? [];
    return toolOutput.text(files.length === 0 ? "This chat has not delivered any files."
      : `Delivered files, newest last: ${files.map(file => `${file.filename} (${String(file.bytes)} bytes)`).join(", ")}.`);
  }
});
