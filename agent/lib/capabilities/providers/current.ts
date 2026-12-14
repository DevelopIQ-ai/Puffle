import type { OrgScopedContext } from "../../org.ts";
import { browserHarnessRuntimeStatus } from "../../system-information.ts";
import { BROWSER_ACTIONS } from "../../browser-harness-contract.ts";
import { channelRuntimeStatuses } from "../../channel-runtime.ts";
import { byokModelProvider, executorBackend, isByokModelChoice, isPersonalCodexModelChoice, query } from "@puffle/memory";
import { PUFFLE_OWNER, SHARED_PROFILE_SUBJECT } from "@puffle/executor";
import { embeddedExecutorConfigured } from "../../executor-v2.ts";
import { AUTHORED_TOOL_NAMES, FRAMEWORK_TOOL_CAPABILITIES } from "../../system-catalog.ts";
import { computerEnabled } from "../../computer.ts";
import { codexIsLinked } from "../../codex-link.ts";
import { describeModel, memberByokProviders, memberModelChoice } from "../../model-choice.ts";
import { BUILT_IN_SKILL_SLUGS } from "../../built-in-skills.ts";
import { requireOrgCaller, memberId } from "../../org.ts";
import { computerEnvVariableNames, envVariablesWithoutHost, usableEnvVariables } from "../../org-env-variables.ts";
import { createCapabilityRegistry } from "../registry.ts";
import type { CapabilityDefinition, CapabilityResolutionContext } from "../types.ts";

const detail = (category: CapabilityDefinition["category"]) => `workspace:info:${category}`;
const definition = (
  id: string,
  name: string,
  category: CapabilityDefinition["category"],
  scope: CapabilityDefinition["scope"],
  summary: string,
  supportedActions: readonly string[],
  restrictions: readonly string[],
  resolve: CapabilityDefinition["resolve"],
  coverage: readonly string[] = [id]
): CapabilityDefinition => ({
  id, name, category, scope, safety: "model-safe", summary, supportedActions,
  restrictions, authoritativeRoute: detail(category), coverage, resolve
});

/**
 * Slugs of the integrations this member may actually call through `run`:
 * their own connection profiles plus the workspace's shared ones, matching
 * the executor's live-installation rule. A profile is callable once it has a
 * reconciled live deployment, so pending and failed updates keep serving the
 * last deployed revision; names stay out until nothing is deployed. Names are
 * bounded local tenant state; another member's personal connections are never
 * listed. Undefined when the tenant predates the embedded executor's tables.
 */
async function usableConnectionSlugs(subject: string): Promise<string[] | undefined> {
  try {
    const rows = await query<{ slug: string }>(
      `SELECT DISTINCT a.slug
         FROM executor_installations i
         JOIN executor_apps a ON a.id = i.app
        WHERE i.owner = $2
          AND i.subject IN ($1, $3)
          AND i.enabled
          AND i.reconciled_deployment IS NOT NULL
          AND i.status NOT IN ('removing', 'removed')
        ORDER BY a.slug`,
      [subject, PUFFLE_OWNER, SHARED_PROFILE_SUBJECT]
    );
    return rows.map((row) => row.slug);
  } catch {
    return undefined;
  }
}

export function createRuntimeCapabilityRegistry(ctx: OrgScopedContext) {
  const caller = requireOrgCaller(ctx);
  const verifiedMemberId = memberId(caller);
  const available = async () => ({ availability: "available" as const });
  let channelPromise: ReturnType<typeof channelRuntimeStatuses> | undefined;
  const channelsFor = () => channelPromise ??= channelRuntimeStatuses(caller.orgId);
  const channelDefinitions: CapabilityDefinition[] = [
    ["channel.web", "Console chat", ["conversation"]],
    ["channel.slack", "Slack", ["conversation", "delivery", "member-count", "member-list", "thread-read", "thread-image-read", "channel-read", "canvas-read"]],
    ["channel.x", "X", ["conversation"]],
    ["channel.agents", "Agent delivery", ["webhook-ingress", "scheduled-delivery", "named-agent-invocation"]],
    ["channel.mcp", "MCP (other assistants)", ["conversation"]],
    ["channel.whatsapp", "WhatsApp", ["conversation", "delivery"]]
  ].map(([id, name, actions]) => definition(
    id as string, name as string, "channels", "organization",
    id === "channel.slack"
      ? "Members: workspace slack_members. DM: outbound channel=slack target=me (verified registry). Files: outbound files[]. memory thread/channel reads current messages; slack_image opens a listed image. slack_canvas reads canvases shared in the current public channel; bot canvases:read required. @Puffle history uses non-durable public search. Puffle chat: load slack_search for a personal account."
      : id === "channel.whatsapp"
        ? "WhatsApp channel. whatsapp_attachment opens a photo, voice note or file listed in the current WhatsApp chat."
        : `${name as string} channel.`, actions as string[],
    [id === "channel.slack" ? "Setup: workspace connection_connect; admin + Slack consent." : "Only actions confirmed by live state are available."],
    async (context) => {
      const status = (await channelsFor()).find(({ id: channelId }) => `channel.${channelId}` === id);
      if (!status) return { availability: "unknown", actions: [], diagnostic: "channel state missing" };
      const degraded = status.state !== undefined && !["unassigned", "not-entitled", "awaiting_admin"].includes(status.state);
      const availability = status.availability ?? (status.configured ? "available" : degraded ? "degraded" : "unavailable");
      return { availability, identity: status.identity, actions: status.configured ? status.capabilities : [], facts: status.state ? { state: status.state } : undefined };
    }
  ));
  const definitions: CapabilityDefinition[] = [
    definition("tools", "Native tools", "tools", "turn", "Tools and owner chat controls.", [...AUTHORED_TOOL_NAMES, ...FRAMEWORK_TOOL_CAPABILITIES.map(({ name }) => name)], ["Mounted tools authoritative. chats: same owner/workspace; no self/chained sends or card answers. Stop is requested; deletion needs owner approval and keeps audit. Never retry uncertain writes."], async () => ({ availability: "unknown", actions: [] }), [...AUTHORED_TOOL_NAMES, ...FRAMEWORK_TOOL_CAPABILITIES.map(({ name }) => name)]),
    definition("agents", "Agents", "agents", "organization", "Agents: get then manage.", ["create", "list", "inspect", "history", "manage", "delete", "named-agent-invocation", "browser_recovery"], ["manage: owner request, expectedUpdatedAt; no transfer, Plugin grants or in-flight cancellation. Save connectionTargets; connectors verify IDs. One trigger; manual via @mention or owner Run now. Browser: owner, exact blocker; reuse profile, check account and changed origin. Uncertain actions stay blocked until verified. Sign-in is not completion. Named calls: verified channel, unique destination."], available, ["agents"]),
    ...channelDefinitions,
    definition("integrations", "Integrations", "integrations", "organization", "run services; workspace accounts.", ["discover", "connect", "recover", "call", "permission", "remove_account"], ["Built-ins: connection_connect, no route research; reauthorize for sign-in, not remove. connection_remove: requester approval, own personal or manager shared; provider account remains. Policy on demand; connection_recovery; verify authorized read. connection_permission: workspace rules admin-only."], async (_context, detail) => {
      // Environment variable names and hosts are bounded tenant
      // metadata, never a value, and listed in detail mode only. A personal
      // variable is the speaker's own.
      const variableScope = { orgId: caller.orgId, memberId: caller.principalType === "user" ? verifiedMemberId : null };
      const [variables, storedOnly] = detail
        ? await Promise.all([usableEnvVariables(variableScope), envVariablesWithoutHost(variableScope)])
        : [[], []];
      const environmentVariables = {
        ...(variables.length === 0 ? {} : {
          environmentVariables: variables.slice(0, 50).map((variable) => ({
            name: variable.name,
            host: variable.allowedHost,
            scope: variable.scope
          }))
        }),
        // Saved without an allowed host: they exist, but cannot be sent anywhere yet.
        ...(storedOnly.length === 0 ? {} : { environmentVariablesWithoutHost: storedOnly.slice(0, 50) })
      };
      // Embedded integrations require an active v2 tenant and its runner.
      // Retained legacy metadata never provides a runtime fallback.
      const configured = (await executorBackend(caller.orgId)) === "v2"
        && embeddedExecutorConfigured();
      if (!configured) {
        return variables.length === 0 && storedOnly.length === 0
          ? { availability: "unavailable", actions: [] }
          : { availability: "degraded", actions: [], facts: environmentVariables };
      }
      // Names are executor inventory: detail mode only, never the compact block.
      const connected = detail ? await usableConnectionSlugs(verifiedMemberId) : undefined;
      return {
        availability: "available",
        actions: ["discover", "connect", "recover", "call"],
        ...(connected === undefined && Object.keys(environmentVariables).length === 0 ? {} : { facts: { ...(connected === undefined ? {} : { connected }), ...environmentVariables } })
      };
    }),
    definition("models", "Models", "models", "member", "Model/account/effort controls.", ["inspect", "select", "reasoning", "select_connection"], ["Explicit current human member only; future steps across own workspace chats. Human sign-in; no uncertain retries. Verify Codex owner."], async (context) => {
      const chosen = await memberModelChoice(caller.orgId, verifiedMemberId);
      const [linked, byokProviders] = await Promise.all([
        chosen === null || isPersonalCodexModelChoice(chosen)
          ? codexIsLinked(caller.orgId, verifiedMemberId)
          : false,
        isByokModelChoice(chosen)
          ? memberByokProviders(verifiedMemberId, [byokModelProvider(chosen)])
          : []
      ]);
      const model = describeModel({ chosen, codexLinked: linked, mock: process.env.PUFFLE_MOCK_MODEL === "1", byokProviders });
      return { availability: "available", identity: model.id, facts: { source: model.source } };
    }),
    definition("skills", "Skills", "skills", "organization", "Skills.", ["list", "load", "prepare", "create", "delete", "inspect", "install", "propose", "run_repo", "setup_status", "execute", "status", "finalize"], ["Manager approval; search: SDK grant."], available, [...BUILT_IN_SKILL_SLUGS]),
    definition("browser", "Browser Harness", "skills", "session", "Websites in this chat. The browser tool defines the active contract; protected rules govern private access and approvals.", BROWSER_ACTIONS, [], async () => {
      const browser = await browserHarnessRuntimeStatus(ctx, caller.orgId);
      return {
        availability: browser.stableEligibility.eligible ? "available" : "unavailable",
        facts: {
          mode: browser.mode,
          sameSessionComputer: browser.access.sameSessionComputer
        }
      };
    }),
    definition("instructions", "Instructions", "instructions", "organization", "Workspace rules and revisions.", ["inspect", "history", "save", "rollback"], ["Explicit human manager request, fresh read and expectedRevision required. Keep protected/secret checks. Conflicts need reread. New sessions only."], available),
    definition("computer", "Computer", "computer", "session", "Desktop for this chat: screen, mouse and keyboard.", ["inspect", "operate"], ["Availability depends on the current workspace session. Covers only the computer tool; bash and file tools run on the chat computer either way."], async (_context, detail) => {
      if (!computerEnabled(caller.orgId)) return { availability: "unavailable" };
      // Names only, in detail mode, like the integration variables: the ones a
      // person put on the computer, from the organization and the speaker's own list.
      const names = detail
        ? await computerEnvVariableNames({ orgId: caller.orgId, memberId: caller.principalType === "user" ? verifiedMemberId : null })
        : [];
      return { availability: "available", ...(names.length === 0 ? {} : { facts: { environmentVariables: names.slice(0, 50) } }) };
    }),
    definition("limits", "Limits", "limits", "turn", "Current product and prompt limits.", ["inspect"], [], available),
    definition("billing", "Billing", "billing", "organization", "Usage and checkout.", ["inspect", "checkout"], ["billing_checkout: requester manager approval of exact supported USD amount; human payment. Not funding confirmation; no refunds or subscription edits."], available),
    definition("organization", "Organization", "organization", "organization", "Workspace and team management.", ["inspect", "members", "invite", "remove_member", "revoke_invitation"], ["members_list is Puffle, not Slack. Team writes: current manager and requester approval. No self-removal; invite is not membership."], available)
  ];
  return createCapabilityRegistry(definitions);
}

export async function resolveCompactRuntimeCapabilities(ctx: OrgScopedContext, context: CapabilityResolutionContext) {
  return createRuntimeCapabilityRegistry(ctx).resolve(context);
}
