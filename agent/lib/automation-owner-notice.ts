import { listSlackMemberRegistry, withActiveTenant, withTenant, type AutomationDefinitionOwner, type AutomationDestinationConfig } from "@puffle/memory";
import { consoleOrigin } from "./console-origin.ts";
import { nativeSlackBindings } from "./native-slack-installation.ts";
import { deliverSlackMessage } from "./slack-delivery.ts";

/**
 * Tells an agent's owner, outside the console, that a run needs them: it is
 * waiting on an approval or an answer, or it stopped for something only they
 * can fix. A direct message goes to the owner's approved Slack account; with
 * no approved mapping, the note goes to the agent's own Slack destination.
 * Each notice has a stable key per target, so one wait or one failure is told
 * once, and a refused direct message never blocks the channel fallback.
 */
export interface AutomationOwnerNotice {
  readonly orgId: string;
  readonly automationId: string;
  readonly agentName: string;
  readonly owner: AutomationDefinitionOwner;
  readonly destinations: readonly AutomationDestinationConfig[];
  readonly runId: string;
  /** Distinguishes notices within one run: one per wait, one per failure. */
  readonly key: string;
  readonly kind: "approval" | "question" | "blocked";
  /** One plain sentence about what the run needs, already written for people. */
  readonly detail?: string;
}

export interface AutomationOwnerNoticeDependencies {
  bindings(orgId: string): Promise<Array<{ channel: string; externalId: string }>>;
  members(orgId: string, teamId: string): Promise<Array<{ slackUserId: string; clerkUserId: string | null; clerkOrganizationId: string | null; state: string; active: boolean }>>;
  send(orgId: string, input: { workspace: string; target: string; body: string; deliveryKey: string }): Promise<{ ok: boolean }>;
  origin(): string | null;
}

const defaults: AutomationOwnerNoticeDependencies = {
  bindings: nativeSlackBindings,
  members: listSlackMemberRegistry,
  send: async (orgId, input) => await withActiveTenant(orgId, tenant => withTenant(tenant, () => deliverSlackMessage(orgId, input))) ?? { ok: false },
  origin: () => consoleOrigin()
};

export function automationOwnerNoticeText(notice: Pick<AutomationOwnerNotice, "agentName" | "kind" | "detail" | "automationId">, origin: string | null): string {
  const name = `*${notice.agentName.replace(/[*_~`<>&]/gu, "")}*`;
  const lead = notice.kind === "approval" ? `${name} is waiting for your approval before it continues.`
    : notice.kind === "question" ? `${name} is waiting for your answer before it continues.`
    : `${name} stopped on something only you can fix.`;
  const detail = notice.detail?.replace(/\s+/gu, " ").trim().slice(0, 400);
  const link = origin === null ? null : `${origin.replace(/\/$/u, "")}/agents/${encodeURIComponent(notice.automationId)}`;
  return [lead, detail, link === null ? null : `Open it in Puffle: <${link}|${notice.agentName.replace(/[|<>]/gu, "")}>`]
    .filter((line): line is string => typeof line === "string" && line.length > 0).join("\n");
}

/** Never throws: a missed notice must not fail or stall the run it describes. */
export async function notifyAutomationOwner(notice: AutomationOwnerNotice, deps: AutomationOwnerNoticeDependencies = defaults): Promise<"owner" | "destination" | "none"> {
  try {
    const body = automationOwnerNoticeText(notice, deps.origin());
    const deliveryKey = `owner-notice:${notice.runId}:${notice.key}`;
    const workspaces = (await deps.bindings(notice.orgId)).filter(binding => binding.channel === "slack").map(binding => binding.externalId);
    for (const workspace of workspaces) {
      const members = await deps.members(notice.orgId, workspace).catch(() => []);
      const owner = members.find(member => member.state === "approved" && member.active
        && member.clerkUserId === notice.owner.principalId && member.clerkOrganizationId === notice.owner.clerkOrganizationId);
      if (owner && (await deps.send(notice.orgId, { workspace, target: owner.slackUserId, body, deliveryKey: `${deliveryKey}:${workspace}:${owner.slackUserId}` })).ok) return "owner";
    }
    for (const destination of notice.destinations) {
      if (destination.type !== "slack") continue;
      const config = destination.config as { workspace?: unknown; target?: unknown };
      if (typeof config.workspace !== "string" || typeof config.target !== "string") continue;
      if ((await deps.send(notice.orgId, { workspace: config.workspace, target: config.target, body, deliveryKey: `${deliveryKey}:${config.workspace}:${config.target}` })).ok) return "destination";
    }
  } catch (cause) {
    console.warn(JSON.stringify({ event: "automation_owner_notice_failed", runId: notice.runId, kind: notice.kind,
      reason: cause instanceof Error ? cause.message.slice(0, 120) : "unknown" }));
  }
  return "none";
}
