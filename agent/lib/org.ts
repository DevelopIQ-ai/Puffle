import { assertPreviewOrganization, getTenant, requireControlPlaneConfigured, turnReadScope, withDatabaseDiagnostics, withReadScope, withTenantDatabase, type ReadScope } from "@puffle/memory";
import { databaseDiagnosticsSink } from "./database-diagnostics.ts";
import { resolveCurrentChannelMember } from "./channel-member.ts";
import { authProvider } from "./auth-provider.ts";
import { revalidateSelfhostCaller } from "./selfhost-member-scope.ts";

/**
 * The slice of the runtime context both tool `ctx` and dynamic resolver `ctx`
 * satisfy: verified session auth, nothing else.
 */
interface AuthPrincipal {
  authenticator?: string;
  principalId?: string;
  principalType?: string;
  attributes?: Readonly<Record<string, unknown>>;
}

export interface OrgScopedContext {
  abortSignal?: AbortSignal;
  session: {
    id?: string;
    turn?: { id: string; sequence?: number };
    /** Set by eve for a delegated task's child session; never from a model argument. */
    parent?: { rootSessionId: string };
    auth: { current?: AuthPrincipal | null; initiator?: AuthPrincipal | null };
  };
}

/**
 * Every state access in this agent is scoped by org. The org comes from
 * verified route auth on the session, never from the model, a tool argument,
 * or a provider response. Production has no implicit org: a principal without
 * an org is refused rather than pointed at a deployment-wide/default memory.
 */
export interface OrgCaller {
  /**
   * The organization whose workspace this turn acts in, from verified
   * authentication. Every workspace is an organization, so there is no second,
   * private scope a caller could be in instead.
   */
  orgId: string;
  /** Raw Clerk identities, present only on a verified Clerk user session. */
  clerkUserId?: string;
  clerkOrganizationId?: string;
  clerkOrganizationRole?: string;
  clerkOrganizationPermissions?: string[];
  clerkOrganizationSlug?: string;
  principalId: string;
  principalType: "user" | "service";
  /**
   * The member's geography as a lowercase ISO alpha-2 code, when the
   * deployment's edge reported it. Absent for service principals, non-Vercel
   * deployments, and any request the edge could not locate.
   */
  memberCountry?: string;
}

export function localOrgFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (authProvider(env) === "selfhost") return false;
  if (env.PUFFLE_ALLOW_ORG_ZERO_FALLBACK === "1") return true;
  return env.NODE_ENV !== "production" && env.PUFFLE_DISABLE_LOCAL_ORG_FALLBACK !== "1";
}

export function assertPreviewTenant(tenantId: string, env: NodeJS.ProcessEnv = process.env): void {
  if (env.VERCEL_ENV !== "preview") return;
  const expectedTenantId = env.PUFFLE_PREVIEW_TENANT_ID;
  if (typeof expectedTenantId !== "string" || expectedTenantId.length === 0) {
    throw new Error("preview tenant is not configured");
  }
  if (tenantId !== expectedTenantId) throw new Error("wrong preview tenant");
}

export function requireOrgCaller(ctx: OrgScopedContext): OrgCaller {
  const caller = ctx.session.auth.current;
  const orgId = caller?.attributes?.orgId;
  if (typeof orgId === "string" && orgId.length > 0) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) {
      throw new Error("orgId must be a lowercase slug.");
    }
    const clerkUserId = caller?.attributes?.clerkUserId;
    const clerkOrganizationId = caller?.attributes?.clerkOrganizationId;
    const clerkOrganizationRole = caller?.attributes?.clerkOrganizationRole;
    const clerkOrganizationSlug = caller?.attributes?.clerkOrganizationSlug;
    for (const [name, value] of [["clerkUserId", clerkUserId], ["clerkOrganizationId", clerkOrganizationId], ["clerkOrganizationRole", clerkOrganizationRole], ["clerkOrganizationSlug", clerkOrganizationSlug]] as const) {
      if (value !== undefined && (typeof value !== "string" || value.length === 0 || value.length > 256)) {
        throw new Error(`${name} must be a non-empty Clerk identifier.`);
      }
    }
    const clerkOrganizationPermissions = caller?.attributes?.clerkOrganizationPermissions;
    if (clerkOrganizationPermissions !== undefined && (
      !Array.isArray(clerkOrganizationPermissions) ||
      clerkOrganizationPermissions.some((permission) => typeof permission !== "string")
    )) throw new Error("clerkOrganizationPermissions must be a string array.");
    const memberCountry = caller?.attributes?.memberCountry;
    if (memberCountry !== undefined && (typeof memberCountry !== "string" || !/^[a-z]{2}$/.test(memberCountry))) {
      throw new Error("memberCountry must be a lowercase ISO alpha-2 code.");
    }
    if (typeof clerkOrganizationId === "string") {
      assertPreviewOrganization(clerkOrganizationId, process.env);
    } else {
      assertPreviewTenant(orgId, process.env);
    }
    return {
      orgId,
      ...(typeof clerkUserId === "string" ? { clerkUserId } : {}),
      ...(typeof clerkOrganizationId === "string" ? { clerkOrganizationId } : {}),
      ...(typeof clerkOrganizationRole === "string" ? { clerkOrganizationRole } : {}),
      ...(Array.isArray(clerkOrganizationPermissions) ? { clerkOrganizationPermissions: clerkOrganizationPermissions as string[] } : {}),
      ...(typeof clerkOrganizationSlug === "string" ? { clerkOrganizationSlug } : {}),
      ...(typeof memberCountry === "string" ? { memberCountry } : {}),
      principalId: caller?.principalId ?? "unknown",
      principalType: caller?.principalType === "service" ? "service" : "user"
    };
  }
  if (localOrgFallbackEnabled()) {
    return {
      orgId: "org-zero",
      principalId: caller?.principalId ?? "local",
      principalType: caller?.principalType === "service" ? "service" : "user"
    };
  }
  throw new Error("authenticated request has no verified orgId");
}

/**
 * The key a member's own rows are written under in the org's database: the
 * bare clerk user id, never the authenticator-prefixed principal. The console
 * writes with clerk's user id, so a runtime read that keeps the `clerk:`
 * prefix misses every row that member saved.
 */
export function memberId(caller: Pick<OrgCaller, "principalId" | "clerkUserId">): string {
  if (typeof caller.clerkUserId === "string") return caller.clerkUserId;
  return caller.principalId.startsWith("clerk:") ? caller.principalId.slice("clerk:".length) : caller.principalId;
}

/**
 * Whether this verified runtime caller may manage the workspace's config. A
 * workspace belongs to an organization, so this is a clerk role question and a
 * caller carrying no clerk organization identity at all is not an admin of one.
 */
export function canManageWorkspaceConfig(caller: {
  principalType: string;
  clerkOrganizationId?: string;
  clerkOrganizationRole?: string;
  clerkOrganizationPermissions?: readonly string[];
}): boolean {
  if (caller.principalType !== "user") return false;
  if (caller.clerkOrganizationId === undefined) return false;
  if (caller.clerkOrganizationRole === "admin" || caller.clerkOrganizationRole === "org:admin") return true;
  return caller.clerkOrganizationPermissions?.includes("org:sys_memberships:manage") === true;
}

/** Reject unattended automation/runtime identities before resolving tenant storage. */
export function requireHumanOrgCaller(ctx: OrgScopedContext): OrgCaller {
  if (ctx.session.auth.current?.principalType !== "user") {
    throw new Error("agent management requires an authenticated tenant user");
  }
  return requireOrgCaller(ctx);
}

export async function withHumanOrgScope<T>(
  ctx: OrgScopedContext,
  work: (caller: OrgCaller) => Promise<T>
): Promise<T> {
  const caller = await revalidateSelfhostCaller(ctx, requireHumanOrgCaller(ctx));
  requireControlPlaneConfigured();
  return withReadScope(async () => {
    const tenant = await getTenant(caller.orgId);
    if (tenant === null) throw new Error(`no active tenant named ${caller.orgId}`);
    return withDatabaseDiagnostics(
      {
        store: "tenant",
        connectionString: tenant.postgresUrl,
        orgId: caller.orgId,
        sessionId: typeof ctx.session?.id === "string" ? ctx.session.id : undefined,
        deploymentId: process.env.VERCEL_DEPLOYMENT_ID
      },
      databaseDiagnosticsSink,
      () => withTenantDatabase(tenant.postgresUrl, () => work(caller))
    );
  }, turnScopeFor(ctx));
}

/**
 * Automation writes need a real Clerk session or a registry-approved Slack
 * mapping. A Slack sender id is never enough to fill a Clerk ownership field.
 */
export async function withVerifiedAutomationMemberScope<T>(
  ctx: OrgScopedContext,
  work: (caller: OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">>) => Promise<T>
): Promise<T> {
  return withHumanOrgScope(ctx, async (caller) => {
    const verified = await verifiedAutomationMember(caller, ctx.session.auth.current);
    if (verified === null) {
      throw new Error("agent management requires a verified Clerk member or approved Slack mapping");
    }
    return work(verified as OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">>);
  });
}

/** Converts only a currently revalidated channel member into an automation caller. */
export async function verifiedAutomationMember(
  caller: OrgCaller,
  auth: AuthPrincipal | null | undefined,
  resolve = resolveCurrentChannelMember
): Promise<(OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">>) | null> {
  if (authProvider() === "selfhost") {
    const current = await revalidateSelfhostCaller({ session: { auth: { current: auth } } }, caller);
    return current.clerkUserId && current.clerkOrganizationId
      ? current as OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">> : null;
  }
  if (
    caller.clerkUserId !== undefined
    && caller.clerkOrganizationId !== undefined
    && caller.principalId === `clerk:${caller.clerkUserId}`
  ) return caller as OrgCaller & Required<Pick<OrgCaller, "clerkUserId" | "clerkOrganizationId">>;
  const member = await resolve(caller.orgId, auth);
  if (member === null) return null;
  return {
    ...caller,
    clerkUserId: member.clerkUserId,
    clerkOrganizationId: member.clerkOrganizationId,
    clerkOrganizationRole: member.clerkOrganizationRole,
    clerkOrganizationPermissions: member.clerkOrganizationPermissions
  };
}

/**
 * Runs `work` for the verified caller with every state access pointed at that
 * org's own database. The app requires the control plane, and an org that is
 * not an active tenant is an error rather than a read of somebody else's data.
 *
 * The lookup is memoized only for the duration of the current invocation
 * (an eve turn, a console request, or an explicit read scope): repeated reads
 * inside it would each be a round trip to a remote control plane, while a
 * process-wide cache would keep serving a suspended customer until restart.
 */
export async function withOrgScope<T>(
  ctx: OrgScopedContext,
  work: (caller: OrgCaller) => Promise<T>
): Promise<T> {
  requireControlPlaneConfigured();
  const caller = await revalidateSelfhostCaller(ctx, requireOrgCaller(ctx));
  // The read scope memoizes the control-plane point reads this and nested
  // calls make against a remote database. When the context names a turn, the
  // scope is that turn rather than one eve step: eve clears step scopes at
  // every step boundary, which would re-read the tenant row in each
  // turn.started handler, recall, and step.started of the same send.
  return withReadScope(async () => {
    const tenant = await getTenant(caller.orgId);
    if (tenant === null) throw new Error(`no active tenant named ${caller.orgId}`);
    return withDatabaseDiagnostics(
      {
        store: "tenant",
        connectionString: tenant.postgresUrl,
        orgId: caller.orgId,
        sessionId: typeof ctx.session?.id === "string" ? ctx.session.id : undefined,
        deploymentId: process.env.VERCEL_DEPLOYMENT_ID
      },
      databaseDiagnosticsSink,
      () => withTenantDatabase(tenant.postgresUrl, () => work(caller))
    );
  }, turnScopeFor(ctx));
}

function turnScopeFor(ctx: OrgScopedContext): ReadScope | undefined {
  const sessionId = ctx.session.id;
  const turnId = ctx.session.turn?.id ?? (ctx as { turn?: { id?: unknown } }).turn?.id;
  if (typeof sessionId !== "string" || sessionId.length === 0) return undefined;
  if (typeof turnId !== "string" || turnId.length === 0) return undefined;
  return turnReadScope(`${sessionId}:${turnId}`);
}

/** A service identity for an org, for background or library callers with no session. */
export function serviceOrgContext(orgId: string): OrgScopedContext {
  return { session: { auth: { current: { principalId: "service", principalType: "service", attributes: { orgId } } } } };
}

/**
 * A verified member's identity for an org, for console routes acting on that
 * person's behalf. Both ids come from route auth the console already verified,
 * never from a request body, so what this carries is who is really asking.
 */
export function memberOrgContext(orgId: string, clerkUserId: string): OrgScopedContext {
  return {
    session: {
      auth: {
        current: {
          principalId: `clerk:${clerkUserId}`,
          principalType: "user",
          attributes: { orgId, clerkUserId }
        }
      }
    }
  };
}
