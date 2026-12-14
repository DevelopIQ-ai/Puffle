import crypto from "node:crypto";
import { defineTool } from "eve/tools";
import { z } from "zod";
import * as memory from "@puffle/memory";
import { readCodexStatus } from "../lib/codex-status.ts";
import { withHumanOrgScope } from "../lib/org.ts";

export { projectModelAccountStatus } from "../lib/codex-status.ts";

const { createUserModelConnectionAttempt, firstServingModelAccount } = memory;

function userId(principalId: string, clerkUserId?: string): string {
  return clerkUserId ?? (principalId.startsWith("clerk:") ? principalId.slice(6) : principalId);
}

const inputSchema = z.object({
  action: z
    .enum(["status", "connect"])
    .describe(
      "`status` reports the signed-in person's selected Codex connection in this organization, including a manually selected teammate. `connect` starts connecting their own Codex subscription."
    )
});

export default defineTool({
  description:
    "Codex subscriptions: use `status` to answer whose Codex connection the signed-in person selected in this organization and whether it is available. A teammate's selected connection is independent of the person's own account being disconnected. `connect` starts connecting only their own subscription. Use workspace model_select for an explicitly requested model or connected-account change; never guess an account owner. Returns only safe account state; consent is completed by the person in Puffle's Models settings.",
  inputSchema,
  async execute(input, ctx) {
    return withHumanOrgScope(ctx, async (caller) => {
      const principalId = userId(caller.principalId, caller.clerkUserId);
      if (input.action === "status") {
        try {
          return await readCodexStatus(caller);
        } catch {
          return {
            status: "unavailable",
            currentWorkspaceUsesCodex: null,
            message: "The selected Codex connection could not be verified. Do not infer that nobody's Codex is in use. Check Models in Settings for the current connection, or choose a replacement model in chat if the saved model is unavailable."
          };
        }
      }
      const connection = await firstServingModelAccount(principalId, "codex");
      if (connection?.status === "active" || connection?.status === "replacing") {
        return { status: connection.status, action: "already_connected" };
      }
      await createUserModelConnectionAttempt({
        attemptId: crypto.randomUUID(),
        principalId,
        provider: "codex",
        expiresAt: new Date(Date.now() + 10 * 60 * 1000)
      });
      return {
        status: "pending",
        action: "open_models",
        path: "/settings/models",
        message: "Open Models in Puffle settings to finish OpenAI consent. Never paste a code or credential into chat."
      };
    });
  }
});
