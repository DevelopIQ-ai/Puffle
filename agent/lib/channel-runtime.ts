import { authProvider } from "./auth-provider.ts";
import { whatsAppConfigured } from "./whatsapp.ts";
import {
  hasNativeSlackCredential as hasChannelSecret,
  nativeSlackBindings as listBindings
} from "./native-slack-installation.ts";

export interface ChannelRuntimeStatus {
  id: "web" | "slack" | "agents" | "mcp" | "whatsapp";
  configured: boolean;
  availability?: "available" | "unavailable" | "degraded" | "unknown";
  capabilities: readonly string[];
  state?: string;
  identity?: string;
  memberCounts?: Awaited<ReturnType<typeof slackMemberCounts>>;
}

/** Read aggregate sync metadata only on demand, never the identity directory. */
async function slackMemberCounts(orgId: string) {
  const definition = "Non-deactivated human Slack accounts, including guests and invited accounts; excludes bots and Slackbot.";
  try {
    const { slackMemberRegistrySync } = await import("@puffle/memory");
    const bindings = (await listBindings(orgId)).filter(binding => binding.channel === "slack");
    const workspaces = await Promise.all(bindings.map(async binding => {
      const workspace = { workspaceId: binding.externalId.toUpperCase(), workspaceName: binding.displayName ?? null };
      try {
        const snapshot = await slackMemberRegistrySync(orgId, binding.externalId);
        if (!snapshot || snapshot.previewSlotId !== null || snapshot.previewEnvironmentId !== null
          || snapshot.previewGeneration !== null || snapshot.previewDeploymentId !== null) {
          return { ...workspace, status: "unavailable" as const, reason: "no_snapshot" };
        }
        if (snapshot.directoryCompletedAt == null && snapshot.state !== "complete") {
          const reason = snapshot.failureCode === "slack_users_list_missing_scope" ? snapshot.failureCode
            : snapshot.failureCode === "missing_users_read_email_scope" ? "member_email_unavailable" : `sync_${snapshot.state}`;
          return { ...workspace, status: "unavailable" as const, reason };
        }
        if (snapshot.activeHumanCount == null || snapshot.directoryCompletedAt == null) {
          return { ...workspace, status: "unavailable" as const, reason: "no_snapshot" };
        }
        const age = Date.now() - snapshot.directoryCompletedAt.getTime();
        if (age < 0 || age > 5 * 60_000) {
          return { ...workspace, status: "unavailable" as const, reason: "stale_snapshot" };
        }
        return { ...workspace, status: "available" as const, activeHumanCount: snapshot.activeHumanCount, asOf: snapshot.directoryCompletedAt.toISOString() };
      } catch {
        return { ...workspace, status: "unavailable" as const, reason: "lookup_failed" };
      }
    }));
    return { status: "available" as const, definition, workspaces };
  } catch {
    return { status: "unavailable" as const, definition, reason: "lookup_failed", workspaces: [] };
  }
}

export function normalizedChannelStatus(status: ChannelRuntimeStatus): ChannelRuntimeStatus {
  return {
    ...status,
    capabilities: [...new Set(status.capabilities)],
    ...(status.identity ? { identity: status.identity } : {})
  };
}

/** Safe live channel state shared by the agent and console adapters. */
export async function channelRuntimeStatuses(orgId: string, options: { includeMemberCounts?: boolean } = {}): Promise<ChannelRuntimeStatus[]> {
  const slackBindings = await listBindings(orgId).then(async (bindings) => {
    const slack = bindings.filter((binding) => binding.channel === "slack");
    const installed = await Promise.all(slack.map((binding) => hasChannelSecret("slack", binding.externalId)));
    return installed.some(Boolean);
  }).catch(() => null);
  const memberCounts = options.includeMemberCounts ? await slackMemberCounts(orgId) : undefined;
  const whatsApp = whatsAppConfigured();
  const statuses: ChannelRuntimeStatus[] = [
    { id: "web", configured: true, availability: "available", capabilities: ["conversation"] },
    { id: "slack", configured: slackBindings === true, availability: slackBindings === null ? "unknown" : slackBindings ? "available" : "unavailable", capabilities: slackBindings ? ["conversation", "delivery", "member-count", "member-list", "thread-read"] : [], ...(memberCounts === undefined ? {} : { memberCounts }) },
    { id: "agents", configured: true, availability: "available", capabilities: ["webhook-ingress", "scheduled-delivery", "named-agent-invocation"] },
    authProvider() === "selfhost"
      ? { id: "mcp", configured: false, availability: "unavailable", capabilities: [] }
      : { id: "mcp", configured: true, availability: "available", capabilities: ["conversation"] },
    { id: "whatsapp", configured: whatsApp, availability: whatsApp ? "available" : "unavailable", capabilities: whatsApp ? ["conversation", "delivery"] : [] }
  ];
  return statuses.map(normalizedChannelStatus);
}
