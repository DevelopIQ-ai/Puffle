
import { setupBilling } from "./edition";
import type { externalConnectionState } from "./connections";
import type { ChannelStatus, ConsoleCaller } from "./console";

function cents(amount: string | number): bigint {
  return BigInt(Math.round(Number(amount) * 1_000_000));
}

export const SETUP_WORKSPACE_REWARD_AMOUNT = cents("1");
export const SETUP_USAGE_REWARD_AMOUNT = cents("1");

export type SetupStepId =
  | "workspace-service"
  | "slack"
  | "drives-doc"
  | "invite-teammate"
  | "workspace-instructions"
  | "workspace-memory"
  | "workspace-skill"
  | "custom-model"
  | "first-chat"
  | "automation";

export type SetupGroupId = "set-up" | "knowledge" | "use";
export type SetupDestination =
  | "connections"
  | "chats"
  | "automations"
  | "drives"
  | "memory"
  | "models"
  | "skills"
  | "instructions"
  | "members";
export type SetupConnectionIntent = "add-connection" | "slack" | "model-account";

interface SetupReward {
  amount: bigint;
  grantKey: string;
}

/** A zero amount turns a catalog entry into a normal, non-monetary step. */
function hasSetupReward(reward: SetupReward | null): reward is SetupReward {
  return reward !== null && reward.amount > BigInt(0);
}

function setupCatalog(catalog: readonly SetupCatalogEntry[], billing: SetupBilling): readonly SetupCatalogEntry[] {
  return billing.rewards === false ? catalog.map((step) => ({ ...step, reward: null })) : catalog;
}

export interface SetupCatalogEntry {
  id: SetupStepId;
  group: SetupGroupId;
  title: string;
  description: string;
  destination: SetupDestination;
  connectionIntent?: SetupConnectionIntent;
  actionLabel: string;
  reward: SetupReward | null;
}

export const SETUP_CATALOG: readonly SetupCatalogEntry[] = [
  {
    id: "workspace-service",
    group: "set-up",
    title: "Connect a service",
    description: "A shared tool or GitHub repo for your team.",
    destination: "connections",
    connectionIntent: "add-connection",
    actionLabel: "Connect",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:workspace-service" }
  },
  {
    id: "slack",
    group: "set-up",
    title: "Add Puffle to Slack",
    description: "Work with Puffle where your team chats.",
    destination: "connections",
    connectionIntent: "slack",
    actionLabel: "Add to Slack",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:slack" }
  },
  {
    id: "drives-doc",
    group: "set-up",
    title: "Upload docs",
    description: "Architecture notes, API schemas or guides.",
    destination: "drives",
    actionLabel: "Upload",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:drives-doc" }
  },
  {
    id: "invite-teammate",
    group: "set-up",
    title: "Invite your team",
    description: "Bring teammates into this workspace.",
    destination: "members",
    actionLabel: "Invite",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:invite-teammate" }
  },
  {
    id: "workspace-instructions",
    group: "knowledge",
    title: "Set instructions",
    description: "Rules Puffle follows in every chat.",
    destination: "instructions",
    actionLabel: "Edit",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:workspace-instructions" }
  },
  {
    id: "workspace-memory",
    group: "knowledge",
    title: "Review memory",
    description: "What Puffle remembers about your work.",
    destination: "memory",
    actionLabel: "Review",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:workspace-memory" }
  },
  {
    id: "workspace-skill",
    group: "knowledge",
    title: "Add a skill",
    description: "A reusable playbook for common tasks.",
    destination: "skills",
    actionLabel: "Add skill",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:workspace-skill" }
  },
  {
    id: "custom-model",
    group: "knowledge",
    title: "Connect a model",
    description: "Use your personal Codex or ChatGPT subscription for inference.",
    destination: "models",
    connectionIntent: "model-account",
    actionLabel: "Connect",
    reward: { amount: SETUP_WORKSPACE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:custom-model" }
  },
  {
    id: "first-chat",
    group: "use",
    title: "Start a chat",
    description: "Ask Puffle to code, debug or run a task.",
    destination: "chats",
    actionLabel: "Start",
    reward: { amount: SETUP_USAGE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:first-chat" }
  },
  {
    id: "automation",
    group: "use",
    title: "Create an agent",
    description: "Run repeatable work on a schedule.",
    destination: "automations",
    actionLabel: "Create",
    reward: { amount: SETUP_USAGE_REWARD_AMOUNT, grantKey: "puffle-setup-v1:automation" }
  }
];

export interface SetupStep {
  id: SetupStepId;
  title: string;
  description: string;
  destination: SetupDestination;
  connectionIntent?: SetupConnectionIntent;
  actionLabel: string;
  complete: boolean;
  claimed: boolean;
  reward: { label: string } | null;
  metadataBadge?: string;
}

export interface SetupGroup {
  id: SetupGroupId;
  title: string;
  scopeLabel?: string;
  subtitle?: string;
  completed: number;
  total: number;
  steps: SetupStep[];
}

export interface SetupStatus {
  completed: number;
  total: number;
  /** Whether this caller can do the workspace-wide steps. */
  canManage: boolean;
  canClaim: boolean;
  rewardSummary: { claimed: string; total: string } | null;
  groups: SetupGroup[];
}

export interface SetupBilling {
  /** False where the deployment has no credits: steps keep their progress but offer no reward. */
  rewards?: boolean;
  /** What a grant key already paid, or null when it was never granted. */
  topUpGrantAmount(orgId: string, grantKey: string): Promise<bigint | null>;
  grantTopUp(input: { orgId: string; grantKey: string; amount: bigint }): Promise<unknown>;
}

type ConnectionState = Awaited<ReturnType<typeof externalConnectionState>>;

export interface SetupDependencies {
  catalog?: readonly SetupCatalogEntry[];
  chats(orgId: string): Promise<readonly unknown[]>;
  automations(orgId: string): Promise<readonly unknown[]>;
  channels(orgId: string, caller: ConsoleCaller): Promise<readonly ChannelStatus[]>;
  connections(orgId: string, caller: ConsoleCaller): Promise<ConnectionState>;
  instructions?(orgId: string): Promise<{ tokens: number; revision: number; markdown: string }>;
  drives?(orgId: string, caller: ConsoleCaller): Promise<readonly unknown[]>;
  skills?(orgId: string): Promise<readonly unknown[]>;
  directory?(caller: ConsoleCaller): Promise<{ members: readonly unknown[]; invitations: readonly unknown[] }>;
  memory?(orgId: string): Promise<readonly unknown[]>;
  /** Whether any of these verified principals has a model account Puffle can use right now. */
  modelAccounts?(principalIds: readonly string[]): Promise<boolean>;
  billing: SetupBilling;
  canClaim(caller: ConsoleCaller): boolean;
}

const defaultDependencies: SetupDependencies = {
  chats: async (orgId) => {
    const { listChats } = await import("./console");
    return listChats(orgId, { limit: 1 }).catch(() => []);
  },
  automations: async (orgId) => {
    const { listDirectAutomationDefinitions } = await import("../../../../agent/lib/automation-definition-authoring");
    return listDirectAutomationDefinitions(orgId).catch(() => []);
  },
  channels: async (orgId, caller) => {
    const { channelStatuses, canManageOrgConfig } = await import("./console");
    return channelStatuses(orgId, canManageOrgConfig(caller)).catch(() => []);
  },
  connections: async (orgId, caller) => {
    const { externalConnectionState } = await import("./connections");
    return externalConnectionState(orgId, caller).catch(() => ({ inventory: { status: "not_configured" }, github: null, dead: [] }));
  },
  instructions: async (orgId) => {
    const { orgInstructionsState } = await import("../../../../agent/lib/org-config");
    return orgInstructionsState(orgId).catch(() => ({ tokens: 0, revision: 0, markdown: "" }));
  },
  drives: async (orgId, caller) => {
    const { listDrives } = await import("./drives");
    return listDrives(orgId, caller.userId).catch(() => []);
  },
  skills: async (orgId) => {
    const { listOrgSkills } = await import("../../../../agent/lib/org-config");
    return listOrgSkills(orgId).catch(() => []);
  },
  /**
   * Setup shares Clerk's rate limit with every console page, so it reads the
   * cached full roster Billing and Chats already use, never the org itself, and
   * asks for invitations only while a second member has not already completed
   * the invite step.
   */
  directory: async (caller) => {
    const { organizationMembers, pendingInvitations } = await import("./organization");
    const { canManageOrgConfig } = await import("./console");
    const members = await organizationMembers(caller).catch(() => []);
    const invitations = members.length > 1
      ? []
      : await pendingInvitations(caller, canManageOrgConfig(caller)).catch(() => []);
    return { members, invitations };
  },
  memory: async (orgId) => {
    const { listPackages } = await import("@puffle/memory");
    return listPackages(orgId).catch(() => []);
  },
  modelAccounts: async (principalIds) => {
    const { codexConnectionIsActive, localCodexDevEnabled } = await import("../../../../agent/lib/codex-link");
    if (localCodexDevEnabled()) return true;
    // One query for the whole roster, however large, rather than one per member.
    const { listUserModelConnections } = await import("@puffle/memory");
    const connections = await listUserModelConnections(principalIds, "codex").catch(() => []);
    return connections.some((connection) => codexConnectionIsActive(connection));
  },
  billing: setupBilling,

  canClaim: (caller) => {
    if (caller.orgRole === "admin" || caller.orgRole === "org:admin") return true;
    if (caller.orgPermissions?.includes("org:sys_memberships:manage")) return true;
    if (typeof caller.has === "function") {
      if (caller.has({ role: "org:admin" })) return true;
      if (caller.has({ permission: "org:sys_memberships:manage" })) return true;
    }
    return false;
  }
};

export class SetupRewardUnavailableError extends Error {
  readonly code = "setup_reward_unavailable";

  constructor() {
    super("This setup reward is not available for this organization");
    this.name = "SetupRewardUnavailableError";
  }
}

export function isSetupStepId(value: unknown): value is SetupStepId {
  return typeof value === "string" && SETUP_CATALOG.some((step) => step.id === value);
}

export async function setupStatus(
  caller: ConsoleCaller,
  overrides: Partial<SetupDependencies> = {}
): Promise<SetupStatus> {
  const dependencies = { ...defaultDependencies, ...overrides };
  const catalog = setupCatalog(overrides.catalog ?? SETUP_CATALOG, dependencies.billing);
  const directoryLoad = dependencies.directory
    ? dependencies.directory(caller)
    : Promise.resolve({ members: [], invitations: [] });
  const [chats, automations, channels, connections, instructions, drives, skills, directory, memory, modelAccount] = await Promise.all([
    dependencies.chats(caller.orgId),
    dependencies.automations(caller.orgId),
    dependencies.channels(caller.orgId, caller),
    dependencies.connections(caller.orgId, caller),
    dependencies.instructions ? dependencies.instructions(caller.orgId) : Promise.resolve({ tokens: 0, revision: 0, markdown: "" }),
    dependencies.drives ? dependencies.drives(caller.orgId, caller) : Promise.resolve([]),
    dependencies.skills ? dependencies.skills(caller.orgId) : Promise.resolve([]),
    directoryLoad,
    dependencies.memory ? dependencies.memory(caller.orgId) : Promise.resolve([]),
    dependencies.modelAccounts
      ? directoryLoad.then((loaded) => dependencies.modelAccounts!(orgPrincipalIds(caller, loaded.members)))
      : Promise.resolve(false)
  ]);
  const complete = completionByStep({
    chats, automations, channels, connections, instructions, drives, skills, directory, memory, modelAccount
  });
  const granted = await Promise.all(catalog.map(async (step) =>
    hasSetupReward(step.reward) ? dependencies.billing.topUpGrantAmount(caller.orgId, step.reward.grantKey) : null
  ));
  const claimed = granted.map((amount) => amount !== null);
  // A claimed step shows what it actually paid, which can differ from today's catalog amount.
  const rewardAmount = (step: SetupCatalogEntry, index: number): bigint => granted[index] ?? step.reward!.amount;
  const steps = catalog.map((step, index): SetupStep => ({
    id: step.id,
    title: step.title,
    description: step.description,
    destination: step.destination,
    connectionIntent: step.connectionIntent,
    actionLabel: step.actionLabel,
    complete: (complete[step.id] ?? false) || (claimed[index] ?? false),
    claimed: claimed[index] ?? false,
    reward: hasSetupReward(step.reward) ? { label: puffleUsd(rewardAmount(step, index)) } : null
  }));
  const groups = groupStatus(steps, dependencies.billing.rewards !== false);
  const rewardSteps = catalog.filter((step) => hasSetupReward(step.reward));
  const claimedAmount = catalog.reduce((total, step, index) =>
    total + (claimed[index] && hasSetupReward(step.reward) ? rewardAmount(step, index) : BigInt(0)), BigInt(0)
  );
  const rewardTotal = catalog.reduce((total, step, index) =>
    total + (hasSetupReward(step.reward) ? rewardAmount(step, index) : BigInt(0)), BigInt(0)
  );
  return {
    completed: steps.filter((step) => step.complete).length,
    total: steps.length,
    canManage: dependencies.canClaim(caller),
    canClaim: rewardSteps.length > 0 && dependencies.canClaim(caller),
    rewardSummary: rewardSteps.length === 0 ? null : {
      claimed: puffleUsd(claimedAmount),
      total: puffleUsd(rewardTotal)
    },
    groups
  };
}

export async function claimSetupReward(
  caller: ConsoleCaller,
  stepId: SetupStepId,
  overrides: Partial<SetupDependencies> = {}
): Promise<SetupStatus> {
  const dependencies = { ...defaultDependencies, ...overrides };
  const catalog = setupCatalog(overrides.catalog ?? SETUP_CATALOG, dependencies.billing);
  const configured = catalog.find((step) => step.id === stepId);
  if (configured === undefined || !hasSetupReward(configured.reward)) throw new SetupRewardUnavailableError();

  const current = await setupStatus(caller, dependencies);
  const step = current.groups.flatMap((group) => group.steps).find((candidate) => candidate.id === stepId);
  if (step === undefined || !step.complete) throw new SetupRewardUnavailableError();
  if (!step.claimed) {
    await dependencies.billing.grantTopUp({
      orgId: caller.orgId,
      grantKey: configured.reward.grantKey,
      amount: configured.reward.amount
    });
  }
  return setupStatus(caller, dependencies);
}

function completionByStep(input: {
  chats: readonly unknown[];
  automations: readonly unknown[];
  channels: readonly ChannelStatus[];
  connections: ConnectionState;
  instructions?: { tokens: number; revision: number; markdown: string };
  drives?: readonly unknown[];
  skills?: readonly unknown[];
  directory?: { members?: readonly unknown[]; invitations?: readonly unknown[] };
  memory?: readonly unknown[];
  modelAccount: boolean;
}): Record<SetupStepId, boolean> {
  const sharedService = input.connections.inventory.status === "ready"
    && input.connections.inventory.integrations.some((integration) =>
      integration.connections.some((connection) => connection.member === null)
    );
  const sharedGitHub = input.connections.github?.accounts.some((account) => account.owner === "org") === true;
  return {
    "workspace-service": sharedService || sharedGitHub,
    slack: input.channels.some((channel) => channel.id === "slack" && channel.configured),
    "drives-doc": (input.drives?.length ?? 0) > 0,
    "invite-teammate": (input.directory?.members?.length ?? 0) > 1 || (input.directory?.invitations?.length ?? 0) > 0,
    "workspace-instructions": (input.instructions?.tokens ?? 0) > 0 || (input.instructions?.markdown?.trim().length ?? 0) > 0 || (input.instructions?.revision ?? 0) > 0,
    "workspace-memory": (input.memory?.length ?? 0) > 0,
    "workspace-skill": (input.skills?.length ?? 0) > 0,
    "custom-model": input.modelAccount,
    "first-chat": input.chats.length > 0,
    automation: input.automations.length > 0
  };
}

/**
 * Model accounts belong to a Clerk principal, not to the org, so the step counts
 * an account only when its owner is the caller or a member on Clerk's full,
 * paged roster.
 */
function orgPrincipalIds(caller: ConsoleCaller, members: readonly unknown[]): string[] {
  const memberIds = members.flatMap((member) => {
    const userId = (member as { userId?: unknown } | null)?.userId;
    return typeof userId === "string" && userId.length > 0 ? [userId] : [];
  });
  return [...new Set([caller.userId, ...memberIds])];
}

function groupStatus(steps: readonly SetupStep[], rewards: boolean): SetupGroup[] {
  const groups: ReadonlyArray<Pick<SetupGroup, "id" | "title" | "scopeLabel" | "subtitle">> = [
    {
      id: "set-up",
      title: "Set up Puffle",
      scopeLabel: "workspace",
      subtitle: "Done once for the whole workspace."
    },
    {
      id: "knowledge",
      title: "Knowledge & skills",
      scopeLabel: "workspace",
      subtitle: "Teach Puffle how your team works."
    },
    {
      id: "use",
      title: "Use Puffle",
      scopeLabel: "you",
      subtitle: rewards ? "Each teammate earns these on their own." : "Each teammate does these on their own."
    }
  ];
  return groups.map((group) => {
    const groupSteps = steps.filter((step) => {
      if (group.id === "set-up") {
        return (
          step.id === "workspace-service" ||
          step.id === "slack" ||
          step.id === "drives-doc" ||
          step.id === "invite-teammate"
        );
      }
      if (group.id === "knowledge") {
        return (
          step.id === "workspace-instructions" ||
          step.id === "workspace-memory" ||
          step.id === "workspace-skill" ||
          step.id === "custom-model"
        );
      }
      return step.id === "first-chat" || step.id === "automation";
    });
    return {
      ...group,
      completed: groupSteps.filter((step) => step.complete).length,
      total: groupSteps.length,
      steps: groupSteps
    };
  });
}

function puffleUsd(amount: bigint): string {
  const centsAmount = (amount + BigInt(5_000)) / BigInt(10_000);
  const dollars = centsAmount / BigInt(100);
  const centsRemainder = centsAmount % BigInt(100);
  return `$${dollars.toString()}.${centsRemainder.toString().padStart(2, "0")}`;
}
