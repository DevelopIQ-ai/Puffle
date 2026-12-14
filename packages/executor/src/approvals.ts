/**
 * What a parked program is asking about. Resolves a pending tool approval on an
 * open tenant executor into the connector, connection scope and member it belongs
 * to, so the caller can match its rules without touching executor internals.
 *
 * Profile convention: a profile subject is a member identity for personal
 * connections; a profile whose subject is the org itself is the shared
 * connection every member may invoke through. A call with no profile uses the
 * app's default bindings and counts as shared.
 */
import {
  ToolPending,
  type AppId,
  type Cursor,
  type DeploymentId,
  type Profile,
  type ProfileId,
  type Tool,
  type ToolName,
} from "@executor-js/sdk/core";
import { SHARED_PROFILE_SUBJECT, type TenantExecutor } from "./tenant.ts";

export const sharedProfileSubject = (_orgId: string) => SHARED_PROFILE_SUBJECT;

/** One tool call's verified context, without a pending request's ids. */
export interface ToolCallContext {
  /** Trusted SDK request identity when resuming an approved call. */
  readonly approvalRequestId?: string;
  /** The app's catalog slug, the stable connector name rules key on. */
  readonly connector: string;
  /** The app's public name, for cards and the Plugins page. */
  readonly service: string;
  /**
   * "user" when the call ran through the member's own profile, so per-member
   * rules apply; "org" for the shared connection and profileless calls, so the
   * workspace rules apply.
   */
  readonly scope: "org" | "user";
  /** Profile name when bound, else the first selected account's label. */
  readonly accountLabel: string | null;
  readonly profileId: string | null;
  readonly profileName?: string | null;
  readonly tool: string;
  readonly inputSchema?: unknown;
  /** Live selected-account annotation, never a model-supplied classification. */
  readonly destructive?: boolean | null;
  readonly readOnly?: boolean | null;
  readonly readOnlyVerified?: boolean;
  /** Capability of the exact framework build that supplied this catalog. */
  readonly supportsToolOnlyApproval?: boolean;
  readonly deployment?: DeploymentId;
  readonly profileRevision?: number;
}

/** The pending interaction decoded for the host's own rule lookup and display. */
export interface PendingToolContext extends ToolCallContext {
  readonly requestId: string;
  readonly expiresAt: number;
}

/** A call being invoked now, before any park, as `tools.call` presents it. */
export interface ToolCallQuery {
  readonly app: AppId;
  readonly profile?: ProfileId | undefined;
  readonly deployment?: DeploymentId | undefined;
  readonly profileRevision?: number | undefined;
  readonly tool: ToolName;
}

const settled = async <A>(promise: Promise<A>): Promise<A | undefined> => {
  try {
    return await promise;
  } catch {
    return undefined;
  }
};

const accountLabelOf = async (
  executor: TenantExecutor["executor"],
  profile: Profile | undefined,
): Promise<string | null> => {
  if (profile === undefined) return null;
  if (profile.name !== null) return profile.name;
  for (const selection of Object.values(profile.accounts)) {
    const first = Array.isArray(selection) ? selection[0] : selection;
    if (first === undefined) continue;
    const account = await settled(executor.accounts.get({ account: first }));
    if (account !== undefined && account.label.length > 0) return account.label;
  }
  return null;
};

/**
 * Resolve the verified context of one call. Returns null when the app or
 * profile is gone, or when the profile's subject is neither the caller nor the
 * shared subject: the caller should refuse the call rather than rule on it.
 */
const resolveToolContext = async (
  executor: TenantExecutor["executor"],
  call: ToolCallQuery,
  subject: string,
): Promise<ToolCallContext | null> => {
  const app = await settled(executor.apps.get({ app: call.app }));
  if (app === undefined) return null;
  let scope: ToolCallContext["scope"] = "org";
  let profile: Profile | undefined;
  if (call.profile !== undefined) {
    profile = await settled(
      executor.apps.profiles.get({ app: call.app, profile: call.profile }),
    );
    if (profile === undefined) return null;
    if (profile.subject === subject) scope = "user";
    else if (profile.subject !== SHARED_PROFILE_SUBJECT) return null;
  }
  // Resolve the exact tool, on the exact profile the call binds. Missing
  // metadata cannot authorize a call whose definition is unavailable.
  let cursor: Cursor | undefined;
  let tool: Tool | undefined;
  let profileRevision: number | undefined;
  do {
    const page = await settled(executor.tools.list({
      app: call.app,
      ...(call.deployment === undefined ? {} : { deployment: call.deployment }),
      ...(call.profileRevision === undefined ? {} : { expectedProfileRevision: call.profileRevision }),
      ...(call.profile === undefined ? {} : { profile: call.profile }),
      ...(cursor === undefined ? {} : { cursor }),
    }));
    if (page === undefined) return null;
    tool = page.items.find(item => item.name === call.tool);
    profileRevision = page.profileRevision;
    cursor = page.next;
  } while (tool === undefined && cursor !== undefined);
  if (tool === undefined) return null;
  return {
    connector: app.slug,
    service: app.name,
    scope,
    accountLabel: await accountLabelOf(executor, profile),
    profileId: call.profile ?? null,
    profileName: profile?.name ?? null,
    tool: call.tool,
    inputSchema: tool.inputSchema,
    destructive: tool.annotations?.destructiveHint ?? null,
    readOnly: tool.readOnly ?? tool.annotations?.readOnlyHint ?? null,
    readOnlyVerified: tool.readOnlyVerified === true,
    supportsToolOnlyApproval: tool.supportsToolOnlyApproval === true,
    deployment: tool.deployment,
    ...(profileRevision === undefined ? {} : { profileRevision }),
  };
};

/**
 * Classify one pending tool approval. Returns null when the app or profile is
 * gone, or when the profile's subject is neither the caller nor the shared
 * subject: the caller should refuse the request rather than ask about it.
 */
export const pendingToolContext = async (
  tenant: TenantExecutor,
  pending: Pick<typeof ToolPending.Type, "requestId" | "invocation" | "expiresAt">,
  subject: string,
): Promise<PendingToolContext | null> => {
  const context = await resolveToolContext(tenant.executor, {
    app: pending.invocation.app,
    profile: pending.invocation.profile,
    deployment: pending.invocation.deployment,
    profileRevision: pending.invocation.profileRevision,
    tool: pending.invocation.tool,
  }, subject);
  return context === null
    ? null
    : { ...context, requestId: pending.requestId, expiresAt: pending.expiresAt };
};

/**
 * The same classification for a call that has not parked yet, so the caller's
 * own rules can answer before an approval row is ever written.
 */
export const callToolContext = async (
  executor: TenantExecutor["executor"],
  call: ToolCallQuery,
  subject: string,
): Promise<ToolCallContext | null> => resolveToolContext(executor, call, subject);
