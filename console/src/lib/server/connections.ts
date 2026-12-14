/**
 * The console's side of the executor seam, server only.
 *
 * Everything a person does to a plugin comes through here: what is connected,
 * starting a sign-in, changing what Puffle may do, and reading the question a
 * chat is waiting on. The browser never learns which executor answered, and no
 * credential or app registration crosses back to it.
 */
import {
  allowExecutorCallAlways,
  completeGitHubInstallation,
  executorApprovalIntent,
  executorKeyAttemptConnectionName,
  executorConnectionState,
  executorIntegrationTools,
  executorInventory,
  finishExecutorOAuthConnect,
  finishExecutorConnectionSetup,
  githubExecutorConnectionName,
  removeExecutorConnection,
  setExecutorToolRule,
  saveExecutorKey,
  saveExecutorOAuthApp,
  startExecutorConnect,
  type ApprovalIntent,
  type ConnectionAudience,
  type ConnectionPermissionScope,
  type ConnectStart,
  type ConnectionRemoved,
  type ExecutorInventory,
  type ExecutorKeySaveOptions,
  type ExecutorIntegrationToolsResult,
  type ExecutorOAuthComplete,
  type KeyField,
  type KeySaved,
  type RuleChoice,
  type RuleResult
} from "../../../../agent/lib/executor";
import { connectionDeadSetups } from "../../../../agent/lib/connection-recovery-store";
import type {
  GitHubConnectionAudience,
  GitHubConnectionSummary
} from "../../../../agent/lib/official-registrations";
import { completeConnectionWaits, connectionWaitCards, connectionWaitsDelivered, deliverConnectionWaits } from "../../../../agent/lib/connection-waits";
import { settleConnectionAuthenticationFailure, settleConnectionAuthenticationSuccess } from "../../../../agent/lib/connection-recovery-store";
import { canManageOrgConfig } from "./console-permissions";
import { createHash } from "node:crypto";
import {
  claimExecutorKeyAttempt,
  executorKeyAttempt,
  markExecutorKeyAttemptSaving,
  reconcileExpiredExecutorKeyAttempt,
  settleExecutorKeyAttempt,
  type ExecutorKeyAttemptClaim,
  type ExecutorKeyAttemptView
} from "../../../../agent/lib/executor-key-attempt";
import {
  executorConnectionOwners,
  forgetExecutorConnectionOwner,
  rememberExecutorConnectionOwner
} from "../../../../agent/lib/executor-connection-owner";
import { memberOrgContext, withOrgScope, type OrgScopedContext } from "../../../../agent/lib/org";
import { envRequestApprovalIntent } from "../../../../agent/lib/env-variable-request";
import { toolApprovalCardIntent } from "../../../../agent/lib/tool-approval-cards";
import { connectionMemberId, privateConnectionMember } from "../../../../agent/lib/private-connections";
import { canDisconnectConnection } from "./connection-removability";
import { after } from "next/server";

export type {
  ApprovalIntent,
  ConnectStart,
  ConnectionRemoved,
  ExecutorInventory,
  ExecutorOAuthComplete,
  KeyField,
  KeySaved,
  RuleChoice,
  RuleResult
};

/**
 * A completed connection finishes every connect call this member parked on
 * that service, in any chat. The wait is recorded before the route answers,
 * so the minute sweep wakes the call even if the deferred delivery never
 * starts; delivery itself runs after the response.
 */
async function scheduleConnectionResume(
  ctx: OrgScopedContext,
  service: string,
  account: string | null | undefined,
  scope: "workspace" | "personal" | undefined,
  accountId?: string
): Promise<void> {
  // The account is already saved: waking the chat is follow-up work and never
  // turns a completed connection into a failed response.
  const completed = await withOrgScope(ctx, async caller => caller.clerkUserId === undefined
    ? [] : completeConnectionWaits(caller.orgId, caller.clerkUserId, service, account, scope, accountId)).catch(cause => {
    // The sweep reconciles durable account-save receipts before expiring waits.
    console.error("connection wait completion failed", { service, cause });
    return [] as readonly string[];
  });
  if (completed.length === 0) return;
  try {
    after(() => withOrgScope(ctx, caller => wakeCompletedWaits(caller.orgId, completed)).catch(() => undefined));
  } catch {
    // No request scope to defer to: the sweep delivers it.
  }
}

/** Whose account a connection with this audience saves. */
function audienceScope(audience: ConnectionAudience): "workspace" | "personal" {
  return audience.shared ? "workspace" : "personal";
}

const WAKE_TRIES = 8;
const WAKE_INTERVAL_MS = 2_000;

/**
 * Wakes the calls a completion just finished, retrying for a few seconds: a
 * person who finishes a card quickly can complete the wait before its call has
 * finished parking, and eve only accepts the wake-up once it has.
 */
async function wakeCompletedWaits(orgId: string, waitIds: readonly string[]): Promise<void> {
  for (let attempt = 0; attempt < WAKE_TRIES; attempt++) {
    await deliverConnectionWaits(orgId, { waitIds });
    if (await connectionWaitsDelivered(orgId, waitIds)) return;
    await new Promise(resolve => setTimeout(resolve, WAKE_INTERVAL_MS));
  }
}

export async function externalKeyAttempt(
  orgId: string,
  member: string | VerifiedConsoleMember,
  attempt: string
): Promise<ExecutorKeyAttemptView & { displayUrl?: string | null }> {
  const memberId = typeof member === "string" ? member : member.userId;
  let state = await executorKeyAttempt(orgId, memberId, attempt);
  if (
    (state.status === "saving" || state.status === "uncertain")
    && state.leaseExpired
    && state.integration !== null
    && state.connectionOwner !== null
    && state.connectionName !== null
  ) {
    const ctx = typeof member === "string" ? memberOrgContext(orgId, member) : consoleMemberOrgContext(orgId, member);
    if (state.connectionIdentity !== undefined) {
      const { v2KeyAttemptOutcome } = await import("../../../../agent/lib/executor-v2-connections");
      const { embeddedExecutorKey } = await import("../../../../agent/lib/executor-v2");
      const identity = state.connectionIdentity;
      const owner = state.connectionOwner;
      const outcome = await withOrgScope(ctx, async caller => (await embeddedExecutorKey(caller)) === null
        ? { status: "retry" as const } : v2KeyAttemptOutcome(caller, attempt, owner, identity));
      if (outcome.status === "uncertain") return { ...state, status: "saving" };
      await reconcileExpiredExecutorKeyAttempt({ orgId, clerkUserId: memberId, attemptId: attempt,
        connectionOwner: state.connectionOwner, connectionName: state.connectionName,
        outcome: outcome.status === "connected" ? "connected" : "retry",
        account: outcome.status === "connected" ? outcome.account : null });
      state = await executorKeyAttempt(orgId, memberId, attempt);
    } else {
      const inventory = await executorInventory(ctx, { includeTools: false });
      if (inventory.status === "ready") {
        const connected = inventory.integrations
          .find((integration) => integration.slug === state.integration)
          ?.connections.find((connection) =>
            connection.owner === state.connectionOwner && connection.name === state.connectionName
          );
        if (connected?.invocationEnabled === false) {
          const finished = await finishExecutorConnectionSetup(ctx, state.integration, connected.name,
            state.connectionOwner === "org" ? { shared: true } : { shared: false, member: memberId });
          // Keep the same attempt and account retryable after another setup failure.
          if (finished.status !== "connected") return { ...state, status: "saving" };
        }
        await reconcileExpiredExecutorKeyAttempt({
          orgId,
          clerkUserId: memberId,
          attemptId: attempt,
          connectionOwner: state.connectionOwner,
          connectionName: state.connectionName,
          outcome: connected === undefined ? "retry" : "connected",
          account: connected?.label ?? null
        });
        state = await executorKeyAttempt(orgId, memberId, attempt);
      }
    }
  }
  if (state.status === "connected" && state.integration !== null && state.connectionName !== null) {
    const ctx = typeof member === "string" ? memberOrgContext(orgId, member) : consoleMemberOrgContext(orgId, member);
    // A completed attempt stays connected when the live readiness check cannot
    // run: the attempt row is the durable record and this is a refresh of it.
    try {
      const { inventory } = await executorConnectionState(ctx, { summary: true });
      if (inventory.status !== "ready") return { ...state };
      const integration = inventory.integrations.find((entry) => entry.slug === state.integration);
      const display = { displayUrl: integration?.displayUrl ?? null };
      const saved = integration?.connections
        .find((connection) => connection.owner === state.connectionOwner && connection.name === state.connectionName);
      if (state.connectionIdentity !== undefined && saved?.identity !== undefined
        && saved.identity !== state.connectionIdentity) return { ...state, ...display, invocationEnabled: false };
      if (saved !== undefined && saved.invocationEnabled === false) {
        // A degraded saved connection gets the same repair a stale attempt
        // does: each read retries setup, so a transient provider failure
        // recovers instead of declaring the connection dead.
        const finished = await finishExecutorConnectionSetup(ctx, state.integration, saved.name,
          state.connectionOwner === "org" ? { shared: true } : { shared: false, member: memberId });
        return { ...state, ...display, invocationEnabled: finished.status === "connected" };
      }
      return { ...state, ...display, invocationEnabled: saved !== undefined };
    } catch {
      return { ...state };
    }
  }
  if (state.status === "preparing" || state.status === "uncertain") return { ...state, status: "saving" };
  if (state.status === "superseded") return { ...state, status: "expired" };
  return state;
}

export async function externalAttemptConnectionName(
  audience: ConnectionAudience,
  attempt: string
): Promise<string> {
  return executorKeyAttemptConnectionName(audience, attempt);
}

export async function claimExternalKeyAttempt(
  orgId: string,
  member: string,
  attempt: string,
  fields: readonly string[],
  connectionOwner: "org" | "user",
  connectionName: string
): Promise<ExecutorKeyAttemptClaim> {
  return claimExecutorKeyAttempt({
    orgId,
    clerkUserId: member,
    attemptId: attempt,
    fields,
    connectionOwner,
    connectionName
  });
}

export async function markExternalKeyAttemptSaving(
  orgId: string,
  member: string,
  attempt: string,
  leaseToken: string
): Promise<void> {
  return markExecutorKeyAttemptSaving({ orgId, clerkUserId: member, attemptId: attempt, leaseToken });
}

export async function settleExternalKeyAttempt(
  orgId: string,
  member: string,
  attempt: string,
  leaseToken: string,
  outcome: "connected" | "retry" | "uncertain",
  account?: string | null
): Promise<void> {
  return settleExecutorKeyAttempt({ orgId, clerkUserId: member, attemptId: attempt, leaseToken, outcome, account });
}

export async function externalInventory(orgId: string, member: string | VerifiedConsoleMember): Promise<ExecutorInventory> {
  return executorInventory(typeof member === "string" ? memberOrgContext(orgId, member) : consoleMemberOrgContext(orgId, member), { includeTools: false });
}

/** One authoritative Executor read plus GitHub metadata for its live rows. */
export async function externalConnectionState(orgId: string, caller: VerifiedConsoleMember, session?: string) {
  const [state, dead] = await Promise.all([
    executorConnectionState(consoleMemberOrgContext(orgId, caller), { summary: true }),
    session === undefined ? Promise.resolve([] as string[]) : connectionDeadSetups(orgId, session).catch(() => [] as string[])
  ]);
  return { ...state, dead };
}

/**
 * A cheap control-plane check for onboarding. It does not contact Executor,
 * GitHub, or Clerk, so a browser may poll it while the workspace instance boots.
 */
export async function externalExecutorSetupState(
  orgId: string
): Promise<{ status: "ready" | "setting_up" | "failed" }> {
  const { executorBackend } = await import("@puffle/memory");
  // The embedded Executor is opened on the tenant's own database per run, so a
  // v2 workspace has no instance to provision: enabled is ready, but only when
  // this deployment can reach a connector runner. Without the runner envs
  // every run reports not_configured, and telling onboarding it is finished
  // would strand the workspace on a dead end. A workspace still on a retired
  // backend has nothing left to poll: its migration is operator work, not
  // setup the browser can wait out.
  if ((await executorBackend(orgId)) !== "v2") return { status: "failed" };
  const { embeddedExecutorConfigured } = await import("../../../../agent/lib/executor-v2");
  return embeddedExecutorConfigured() ? { status: "ready" } : { status: "failed" };
}

export interface ConnectionOwnerProfile {
  userId: string;
  name: string;
  imageUrl: string | null;
}

/** Adds the verified teammate who connected each visible account when it was recorded. */
export async function withConnectionOwners(
  orgId: string,
  inventory: ExecutorInventory,
  members: readonly ConnectionOwnerProfile[],
  caller: { userId: string; canManage: boolean },
  ownersRead?: Promise<Awaited<ReturnType<typeof executorConnectionOwners>>>
): Promise<ExecutorInventory> {
  if (inventory.status !== "ready") return inventory;
  const memberById = new Map(members.map((member) => [member.userId, member]));
  // Executor keeps a member's own account under a digest of their id, never the id itself.
  const memberByDigest = new Map(members.map((member) => [connectionMemberId(member.userId), member]));
  // This is presentation metadata for rows Executor already made visible.
  // Never use it to filter accounts or authorize tools.
  const owners = await (ownersRead ?? executorConnectionOwners(orgId)).catch(() => []);
  const ownerByConnection = new Map(
    owners.map((owner) => [`${owner.integration}\u0000${owner.owner}\u0000${owner.name}`, owner.clerkUserId])
  );
  return {
    ...inventory,
    integrations: inventory.integrations.map((integration) => ({
      ...integration,
      connections: integration.connections.map((connection) => {
        const memberId = inventory.isolation === "executor" && connection.owner === "user"
          ? connection.member
          : ownerByConnection.get(`${integration.slug}\u0000${connection.owner}\u0000${connection.name}`)
            ?? connection.member;
        const addedBy = memberId == null ? null : memberById.get(memberId) ?? memberByDigest.get(memberId) ?? null;
        const you = connection.owner === "user" && (memberId === connectionMemberId(caller.userId) || memberId === caller.userId);
        return { ...connection, addedBy, you, canDisconnect: canDisconnectConnection(connection, inventory.isolation, caller) };
      })
    }))
  };
}

export type GitHubConnectionSummaryWithOwners = Omit<GitHubConnectionSummary, "accounts"> & {
  accounts: Array<GitHubConnectionSummary["accounts"][number] & { addedBy: ConnectionOwnerProfile | null }>;
};

/** Adds the verified teammate who connected each GitHub installation. */
export async function withGitHubConnectionOwners(
  orgId: string,
  summary: GitHubConnectionSummary | null,
  members: readonly ConnectionOwnerProfile[],
  inventory?: ExecutorInventory,
  /** The owners read the inventory already made, so it is not made twice. */
  ownersRead?: Promise<Awaited<ReturnType<typeof executorConnectionOwners>>>
): Promise<GitHubConnectionSummaryWithOwners | null> {
  if (summary === null) return null;
  const memberById = new Map(members.map((member) => [member.userId, member]));
  const ownerRows = summary.isolation === "executor" ? [] : await (ownersRead ?? executorConnectionOwners(orgId)).catch(() => []);
  const ownerByConnection = new Map(
    ownerRows.map((owner) => [`${owner.integration}\u0000${owner.owner}\u0000${owner.name}`, owner.clerkUserId])
  );
  return {
    ...summary,
    accounts: summary.accounts.map((account) => {
      if (summary.isolation === "executor" && inventory?.status === "ready") {
        const connection = inventory.integrations.find(value => value.slug === "github")?.connections.find(value =>
          value.owner === account.owner && value.member === account.member && value.github?.installationId === account.installationId
        );
        return { ...account, addedBy: (connection as { addedBy?: ConnectionOwnerProfile | null } | undefined)?.addedBy ?? null };
      }
      const audience: ConnectionAudience | null = account.owner === "org"
        ? { shared: true }
        : account.member === null
          ? null
          : { shared: false, member: account.member };
      const connectionName = audience === null
        ? null
        : githubExecutorConnectionName(account.installationId, audience);
      const memberId = connectionName === null
        ? account.member
        : ownerByConnection.get(`github\u0000${account.owner}\u0000${connectionName}`) ?? account.member;
      return {
        ...account,
        addedBy: memberId === null ? null : memberById.get(memberId) ?? null
      };
    })
  };
}

export async function externalIntegrationTools(
  orgId: string,
  member: string | VerifiedConsoleMember,
  integration: string
): Promise<ExecutorIntegrationToolsResult> {
  const result = await executorIntegrationTools(
    typeof member === "string" ? memberOrgContext(orgId, member) : consoleMemberOrgContext(orgId, member), integration
  );
  if (result.status !== "ready") return result;
  return {
    status: "ready",
    tools: result.tools.map(({ inputSchema: _inputSchema, ...tool }) => ({
      ...tool,
      description: tool.description === null ? null : tool.description.slice(0, 120)
    }))
  };
}

/** Save one live connector tool for shared accounts or the verified member's own accounts. */
export async function saveExternalToolRule(
  orgId: string,
  caller: VerifiedConsoleMember,
  integration: string,
  tool: string,
  scope: ConnectionPermissionScope,
  choice: RuleChoice
): Promise<RuleResult> {
  return setExecutorToolRule(consoleMemberOrgContext(orgId, caller), integration, tool, scope, choice);
}

export async function removeExternalConnection(
  orgId: string,
  integration: string,
  name: string,
  caller: VerifiedConsoleMember,
  canManage: boolean,
  owner?: "org" | "user"
): Promise<ConnectionRemoved> {
  const ownPrivate = privateConnectionMember(name) === connectionMemberId(caller.userId);
  const audience: ConnectionAudience = owner === "user" ? { shared: false, member: caller.userId }
    : owner === "org" ? { shared: true } : ownPrivate
    ? { shared: false, member: caller.userId }
    : canManage
      ? { shared: true }
      : { shared: false, member: caller.userId };
  const removed = await removeExecutorConnection(consoleMemberOrgContext(orgId, caller), integration, name, audience);
  if (removed.status === "removed") {
    await forgetExecutorConnectionOwner(orgId, integration, audience.shared ? "org" : "user", name).catch(() => undefined);
  }
  return removed;
}

/** Records a key connection only after Executor has confirmed the credential was saved. */
export async function rememberExternalConnectionOwner(
  orgId: string,
  input: { integration: string; owner: "org" | "user"; name: string; clerkUserId: string },
  options: { saved?: boolean } = {}
): Promise<void> {
  await rememberExecutorConnectionOwner(orgId, input, options);
}

interface VerifiedConsoleMember {
  userId: string;
  clerkOrgId: string;
  orgRole: string | undefined;
  orgPermissions: string[] | undefined;
  has?: (params: { role?: string; permission?: string }) => boolean;
}

export function consoleMemberOrgContext(orgId: string, caller: VerifiedConsoleMember): OrgScopedContext {
  return {
    session: {
      auth: {
        current: {
          principalId: `clerk:${caller.userId}`,
          principalType: "user",
          attributes: {
            orgId,
            clerkUserId: caller.userId,
            clerkOrganizationId: caller.clerkOrgId,
            ...(caller.orgRole === undefined ? {} : { clerkOrganizationRole: caller.orgRole }),
            ...(caller.orgPermissions === undefined ? {} : { clerkOrganizationPermissions: caller.orgPermissions })
          }
        }
      }
    }
  };
}

export async function connectExternalService(
  orgId: string,
  integration: string,
  audience: ConnectionAudience,
  caller: VerifiedConsoleMember,
  githubAuthorizationOrigin?: string,
  githubInstallationId?: string,
  connectionName?: string
): Promise<ConnectStart> {
  const ctx = consoleMemberOrgContext(orgId, caller);
  const started = await startExecutorConnect(
    ctx,
    integration,
    {
      githubAuthorizationOrigin,
      oauthCallbackOrigin: githubAuthorizationOrigin,
      githubInstallationId,
      connectionName
    },
    audience
  );
  // An account can be ready the moment Connect is clicked (an existing GitHub
  // installation, say), with no sign-in to come back from: wake the chat here.
  if (started.status === "connected") await scheduleConnectionResume(ctx, integration, started.account, audienceScope(audience));
  return started;
}

export async function finishExternalOAuth(
  orgId: string,
  caller: VerifiedConsoleMember,
  input: {
    state: string | null;
    code: string | null;
    error: string | null;
    callbackDomain: string | null;
    issuer?: string | null;
    composioStatus?: string | null;
    connectedAccountId?: string | null;
  }
): Promise<ExecutorOAuthComplete> {
  const ctx = consoleMemberOrgContext(orgId, caller);
  const finished = await finishExecutorOAuthConnect(ctx, input);
  if (finished.status === "connected") {
    // Close the chat's sign-in step, so its card shows the saved account rather
    // than an abandoned setup. Bookkeeping never undoes a completed connection.
    if (input.state) {
      await settleConnectionAuthenticationSuccess(orgId, caller.userId,
        createHash("sha256").update(input.state).digest("hex")).catch(cause => {
        console.error("connection sign-in settlement failed", { orgId, integration: finished.integration, cause });
      });
    }
    await scheduleConnectionResume(ctx, finished.integration, finished.account, finished.scope, finished.accountId);
  }
  return finished;
}

/** Bind a terminal provider callback to the exact sign-in attempt recorded for
 * this verified member. The browser receives only the safe state hash. */
export async function settleExternalOAuthFailure(
  orgId: string,
  caller: VerifiedConsoleMember,
  providerState: string | null,
  outcome: "authorization_incomplete" | "authentication_rejected" | "provider_configuration_invalid" | "request_rejected"
): Promise<{ integration: string; state: string } | null> {
  if (providerState === null || providerState.length === 0 || providerState.length > 4096) return null;
  const state = createHash("sha256").update(providerState).digest("hex");
  const settled = await settleConnectionAuthenticationFailure(orgId, caller.userId, state, "oauth", outcome);
  return settled === null ? null : { integration: settled.service, state };
}

export async function finishExternalGitHub(
  orgId: string,
  caller: VerifiedConsoleMember,
  input: {
    installationId: string;
    bindingId?: string;
    refreshExisting?: boolean;
    token: string;
    expiresAt: number;
    accountLabel: string | null;
    repositoryCount: number;
    managementUrl: string | null;
  },
  audience: GitHubConnectionAudience
): Promise<KeySaved> {
  const ctx = consoleMemberOrgContext(orgId, caller);
  const saved = await completeGitHubInstallation(ctx, input, audience);
  if (saved.status === "connected") {
    await scheduleConnectionResume(ctx, "github", saved.account, audience.owner === "org" ? "workspace" : "personal");
  }
  return saved;
}

/**
 * Saves a key a person typed in Puffle's secure form.
 *
 * The value is read from the request and passed straight through to the seam,
 * which sends it to the workspace's own executor. Nothing here writes it down
 * and nothing here gives any of it back.
 */
export async function saveExternalKey(
  orgId: string,
  member: string | VerifiedConsoleMember,
  integration: string,
  values: Record<string, string>,
  audience: ConnectionAudience,
  options: ExecutorKeySaveOptions = {}
): Promise<KeySaved> {
  const ctx = typeof member === "string" ? memberOrgContext(orgId, member) : consoleMemberOrgContext(orgId, member);
  const saved = await saveExecutorKey(ctx, integration, values, audience, options);
  if (saved.status === "connected") {
    await scheduleConnectionResume(ctx, integration, saved.account, audienceScope(audience));
  }
  return saved;
}

/** Save a provider app in Executor, then return the normal provider sign-in. */
export async function saveExternalOAuthApp(
  orgId: string,
  integration: string,
  credentials: { clientId: string; clientSecret: string },
  audience: ConnectionAudience,
  caller: VerifiedConsoleMember,
  oauthCallbackOrigin: string,
  connectionName?: string
): Promise<ConnectStart> {
  const ctx = consoleMemberOrgContext(orgId, caller);
  const saved = await saveExecutorOAuthApp(ctx, integration, credentials, { oauthCallbackOrigin, connectionName }, audience);
  if (saved.status === "connected") await scheduleConnectionResume(ctx, integration, saved.account, audienceScope(audience));
  return saved;
}

export async function pendingApprovalIntent(
  orgId: string,
  sessionId: string,
  callId: string,
  caller: VerifiedConsoleMember
): Promise<ApprovalIntent | null> {
  // A write sent with environment variables waits on eve's own card rather
  // than an executor park, and records its words in the tenant database.
  return await executorApprovalIntent(consoleMemberOrgContext(orgId, caller), { sessionId, callId })
    ?? await envRequestApprovalIntent(orgId, caller.userId, sessionId, callId)
    ?? await toolApprovalCardIntent(orgId, caller.userId, sessionId, callId);
}

export async function alwaysAllowPendingCall(
  orgId: string,
  sessionId: string,
  callId: string,
  caller: VerifiedConsoleMember
): Promise<RuleResult | { status: "forbidden" }> {
  // The runtime resolves the parked call and authorizes its exact owner scope.
  return allowExecutorCallAlways(consoleMemberOrgContext(orgId, caller), { sessionId, callId });
}

/**
 * The cards of this member's connect calls parked in one chat. A parked call
 * has no tool output yet, so the chat reads the card it would have shown from
 * here. Only the verified member's own waits are returned.
 */
export async function externalConnectionWaitCards(
  orgId: string,
  caller: VerifiedConsoleMember,
  sessionId: string
): Promise<readonly { callId: string; service: string; status: string; card: Record<string, unknown>; expiresAt: string; result?: Record<string, unknown> }[]> {
  return withOrgScope(consoleMemberOrgContext(orgId, caller), () => connectionWaitCards(orgId, caller.userId, sessionId));
}
