import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { z } from "zod";
import { isAutomationPrincipal } from "../lib/automation-run-auth.ts";
import { withOrgScope } from "../lib/org.ts";
import { deliverSlackMessage, type SlackOutboundFile } from "../lib/slack-delivery.ts";
import { readDeliverableFile } from "../lib/deliver-file.ts";
import { downloadChatArtifact, listChatArtifacts } from "../lib/chat-artifacts.ts";
import { consoleEnvironment } from "../lib/console-store.ts";
import { prepareOutboundFiles } from "../lib/outbound-file-preparation.ts";

class OutboundFileError extends Error {
  constructor(readonly status: "terminal" | "retryable", message: string) { super(message); }
}

export default defineTool({
  description:
    "Send an outbound message that is not the reply to this turn, through this workspace's native Slack app. Slack can also carry finished sandbox files (images, GIFs, documents) through files[]. Use it only when a person names that separate destination: the normal answer to the current turn goes back to the conversation that started it, never through this tool. Configured agents must return finalOutput instead; the runtime delivers it to every reviewed destination after the run completes. For 'send me a Slack message', use Slack target me; the runtime resolves the current person through the member registry, so try it before asking for a member ID. Other Slack destinations take a channel name such as #daily-standup or a channel/member ID, plus workspace when several Slack workspaces match. Always pass a stable deliveryKey derived from the source event and destination so a retried step cannot send twice. Native Slack needs no separate integration connection.",
  inputSchema: z.object({
    channel: z.literal("slack"),
    target: z.string().min(1).max(300).describe("Use me for a DM to the current person, resolved from their verified account through the member registry. Otherwise a channel name such as #daily-standup, or a Slack channel/member ID. Use #me for a channel named me."),
    body: z.string().min(1).max(38_000)
      .describe("Renders as Slack mrkdwn, not markdown: *bold*, <url|label> links, • list items. **, [label](url), and # headings print literally."),
    workspace: z.string().min(1).max(200).optional()
      .describe("Slack team ID, required only when several Slack workspaces are connected."),
    files: z.array(z.object({
      path: z.string().min(1).max(1000).optional(),
      filename: z.string().min(1).max(255).optional(),
      artifact: z.string().min(1).max(255).optional()
    }).strict()).min(1).max(10).optional()
      .describe("Files to attach: images, GIFs, videos, PDFs, up to 25MB each. Each entry takes either path (a finished sandbox file) or artifact (the filename returned by browser screenshot capture or deliver_file in this chat), never both. Only set this when the person asked for the file to be sent to Slack."),
    deliveryKey: z.string().min(1).max(200).optional()
  }).strict(),
  async execute(input, ctx) {
    const principal = ctx.session.auth.current;
    if (isAutomationPrincipal(principal)) {
      return {
        ok: true,
        status: "reserved" as const,
        message: "No message was sent by this tool. Return the complete body you intended to send in finalOutput; the runtime will deliver finalOutput to this agent's configured destinations, along with any files already delivered through deliver_file during this run."
      };
    }
    return withOrgScope(ctx, async (caller) => {
      let target = input.target;
      let workspace = input.workspace;
      if (input.target.trim().toLowerCase() === "me") {
        const { resolveSlackSelfDestination } = await import("../lib/slack-self-destination.ts");
        const destination = await resolveSlackSelfDestination(caller, principal, workspace);
        if (!destination.ok) return { ...destination, failed: true, status: "retryable" as const };
        target = destination.target;
        workspace = destination.workspace;
      }
      let files: SlackOutboundFile[] | undefined;
      if (input.files !== undefined && input.files.length > 0) {
        let deliveredArtifacts: ReturnType<typeof listChatArtifacts> | undefined;
        let sandbox: ReturnType<typeof ctx.getSandbox> | undefined;
        try {
          files = await prepareOutboundFiles(input.files, async requested => {
            if (requested.path !== undefined && requested.artifact !== undefined) {
              throw new OutboundFileError("terminal", "Pass either path or artifact for each file, not both.");
            }
            if (requested.artifact !== undefined) {
              let listed: Awaited<ReturnType<typeof listChatArtifacts>>;
              try {
                deliveredArtifacts ??= listChatArtifacts({
                  orgId: caller.orgId,
                  environment: consoleEnvironment(),
                  sourceSessionId: ctx.session.id
                });
                listed = await deliveredArtifacts;
              } catch (cause) {
                throw new OutboundFileError("retryable", `Delivered files could not be listed: ${cause instanceof Error ? cause.message : String(cause)}`);
              }
              // A filename delivered more than once resolves to the newest copy.
              const match = [...listed].reverse().find(artifact => artifact.filename === requested.artifact);
              if (match === undefined) {
                throw new OutboundFileError("terminal", `"${requested.artifact}" is not available in this chat. Use an artifact filename returned by browser screenshot capture or deliver_file, or pass a sandbox path.`);
              }
              try {
                return { filename: match.filename, bytes: await downloadChatArtifact(match), mediaType: match.mediaType };
              } catch (cause) {
                throw new OutboundFileError("retryable", `Delivered file "${requested.artifact}" could not be loaded: ${cause instanceof Error ? cause.message : String(cause)}`);
              }
            }
            if (requested.path === undefined) {
              throw new OutboundFileError("terminal", "Each file needs a path or an artifact.");
            }
            const currentSandbox = await (sandbox ??= ctx.getSandbox());
            const artifact = await readDeliverableFile(currentSandbox, requested.path, requested.filename);
            if (!artifact.ok) {
              throw new OutboundFileError("terminal", artifact.reason);
            }
            return { filename: artifact.filename, bytes: artifact.bytes, mediaType: artifact.mediaType };
          });
        } catch (cause) {
          if (!(cause instanceof OutboundFileError)) throw cause;
          return { ok: false, failed: true, status: cause.status, code: "file_unavailable", message: cause.message };
        }
      }
      // With no delivery key the receipt is keyed to the installation and
      // channel this resolves to, which the tool cannot know yet.
      return deliverSlackMessage(caller.orgId, {
        target,
        body: input.body,
        ...(input.deliveryKey === undefined ? {} : { deliveryKey: input.deliveryKey }),
        ...(workspace === undefined ? {} : { workspace }),
        ...(files === undefined ? {} : { files })
      });
    });
  },
  approval: never()
});
