import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { accountDirectoryConfigured, accountMembershipPage } from "./account-directory.ts";
import { authProvider } from "./auth-provider.ts";
import { getAutomationDefinitionRun, withActiveTenant, withTenant } from "@puffle/memory";
import { orgIdForClerk } from "./org-id.ts";

export interface AutomationMemberAuthorization { clerkUserId: string; clerkOrganizationId: string }
interface PrincipalLike { principalType?: unknown; authenticator?: unknown; attributes?: Record<string, unknown> }

export function isAutomationPrincipal(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const principal = value as PrincipalLike;
  const attributes = principal.attributes;
  return principal.principalType === "service" && principal.authenticator === "automation" && attributes?.automationRevisionId === "direct" &&
    ["orgId", "automationId", "runId", "automationLeaseProof"].every(key => typeof attributes[key] === "string" && attributes[key]!.length > 0);
}

export function automationLeaseProof(leaseToken: string): string {
  return createHash("sha256").update(leaseToken).digest("hex");
}

type DirectRunAccess = { leaseToken: string | null; status: string; leaseUntil: Date | null; clerkUserId: string | null; clerkOrganizationId: string | null };

export class AutomationOwnerAuthorizationError extends Error {
  constructor(message = "agent owner authorization is unavailable or expired") {
    super(message);
    this.name = "AutomationOwnerAuthorizationError";
  }
}

/** Direct runs alone may use the retained computer, fenced by their active lease. */
export async function authorizeAutomationBrowser(
  orgId: string,
  principalValue: unknown,
  read?: (input: { orgId: string; automationId: string; runId: string }) => Promise<DirectRunAccess | null>,
  authorizeMembership: (orgId: string, authorization: AutomationMemberAuthorization) => Promise<void> = authorizeAutomationMemberOrganization
): Promise<AutomationMemberAuthorization> {
  return authorizeAutomationOwner(orgId, principalValue, read, authorizeMembership);
}

/** Revalidate the exact leased run and its owner's current organization membership. */
export async function authorizeAutomationOwner(
  orgId: string,
  principalValue: unknown,
  read: (input: { orgId: string; automationId: string; runId: string }) => Promise<DirectRunAccess | null> = input => withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
    const run = await getAutomationDefinitionRun(input.orgId, input.runId);
    if (!run || run.automationId !== input.automationId) return null;
    return { leaseToken: run.leaseToken, status: run.status, leaseUntil: run.leaseUntil, clerkUserId: run.definition.owner.principalId, clerkOrganizationId: run.definition.owner.clerkOrganizationId };
  })),
  authorizeMembership: (orgId: string, authorization: AutomationMemberAuthorization) => Promise<void> = authorizeAutomationMemberOrganization
): Promise<AutomationMemberAuthorization> {
  if (!isAutomationPrincipal(principalValue)) throw new AutomationOwnerAuthorizationError("verified direct agent identity is required");
  const attributes = (principalValue as PrincipalLike).attributes!;
  if (attributes.orgId !== orgId) throw new AutomationOwnerAuthorizationError("agent identity does not match this workspace");
  const row = await read({ orgId, automationId: attributes.automationId as string, runId: attributes.runId as string });
  /* The lease token proves ownership; a still-owned run whose lease merely
     lapsed (heartbeat stalled, worker suspended) must not freeze live work. */
  if (!row?.leaseToken || row.status !== "running" ||
      automationLeaseProof(row.leaseToken) !== attributes.automationLeaseProof || row.clerkUserId !== attributes.clerkUserId ||
      row.clerkOrganizationId !== attributes.clerkOrganizationId || !row.clerkUserId || !row.clerkOrganizationId) {
    throw new AutomationOwnerAuthorizationError();
  }
  const authorization = { clerkUserId: row.clerkUserId, clerkOrganizationId: row.clerkOrganizationId };
  await authorizeMembership(orgId, authorization);
  // Membership reads may wait for a rate limit. A cancelled or replaced run
  // must not gain browser access from a lease checked before that wait.
  const current = await read({ orgId, automationId: attributes.automationId as string, runId: attributes.runId as string });
  if (!current?.leaseToken || current.status !== "running"
      || automationLeaseProof(current.leaseToken) !== attributes.automationLeaseProof
      || current.clerkUserId !== authorization.clerkUserId || current.clerkOrganizationId !== authorization.clerkOrganizationId) {
    throw new AutomationOwnerAuthorizationError();
  }
  return authorization;
}

/**
 * Final browser-copy publication may finish after a normal run settles. This
 * path is intentionally narrower than run authorization: it derives the run
 * from the bound direct-computer session and permits only its still-owned
 * running/completed run. It is not an authorization for browser reads/actions.
 */
export async function authorizeAutomationBrowserFinalSave(
  orgId: string,
  runId: string,
  ownerPrincipalId: string
): Promise<AutomationMemberAuthorization & { automationId: string }> {
  if (!ownerPrincipalId.startsWith("clerk:")) throw new Error("agent owner authorization is unavailable or expired");
  const run = await withActiveTenant(orgId, tenant => withTenant(tenant, () => getAutomationDefinitionRun(orgId, runId)));
  const owner = run?.definition.owner;
  if (!run || run.orgId !== orgId || run.runId !== runId || !run.leaseToken
      || (run.status !== "running" && run.status !== "completed")
      || ownerPrincipalId !== `clerk:${owner?.principalId}` || !owner?.clerkOrganizationId) {
    throw new Error("agent owner authorization is unavailable or expired");
  }
  const [{ getAutomationDefinition }, { directAutomationAdapters }] = await Promise.all([
    import("@puffle/memory"), import("./automation-definition-authoring.ts")
  ]);
  const currentDefinition = await withActiveTenant(orgId, tenant => withTenant(tenant,
    () => getAutomationDefinition(orgId, run.automationId, directAutomationAdapters)));
  if (!currentDefinition?.enabled || currentDefinition.owner.principalId !== owner.principalId
      || currentDefinition.owner.clerkOrganizationId !== owner.clerkOrganizationId) {
    throw new Error("agent owner authorization is unavailable or expired");
  }
  const authorization = { clerkUserId: owner.principalId, clerkOrganizationId: owner.clerkOrganizationId };
  await authorizeAutomationMemberOrganization(orgId, authorization);
  return { ...authorization, automationId: run.automationId };
}

export interface AutomationEmailAuthorizationDependencies {
  organizationIdForClerk(clerkOrganizationId: string): Promise<string>;
  isMember(input: AutomationMemberAuthorization): Promise<boolean>;
  wait?(milliseconds: number): Promise<void>;
}

export class AutomationEmailAuthorizationUnavailableError extends Error {
  constructor() {
    super("Organization membership could not be verified.");
    this.name = "AutomationEmailAuthorizationUnavailableError";
  }
}

function membershipReadRetryDelay(cause: unknown, attempt: number): number | null {
  if (!(cause instanceof Error)) return null;
  const status = "status" in cause ? cause.status : undefined;
  const retryableStatus = status === 408 || status === 429 || (typeof status === "number" && status >= 500 && status < 600);
  if (status !== undefined && !retryableStatus) return null;
  // Clerk wraps fetch failures in a response error without an HTTP status.
  const network = cause instanceof TypeError || cause.name === "TimeoutError"
    || (cause.name === "ClerkAPIResponseError" && "errors" in cause && Array.isArray(cause.errors)
      && cause.errors.some(error => error?.code === "unexpected_error"));
  if (!retryableStatus && !network) return null;
  const retryAfter = "retryAfter" in cause ? cause.retryAfter : undefined;
  return typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.min(30_000, Math.max(500, retryAfter * 1_000)) : 500 * 2 ** attempt;
}

const emailAuthorizationDependencies: AutomationEmailAuthorizationDependencies = {
  organizationIdForClerk: orgIdForClerk,
  async isMember({ clerkUserId, clerkOrganizationId }) {
    if (authProvider() === "selfhost") {
      const { selfhostMember } = await import("@puffle/memory");
      return await selfhostMember(clerkOrganizationId, clerkUserId) !== null;
    }
    if (!accountDirectoryConfigured()) throw new Error("the account directory is required to authorize agent delivery");
    for (let offset = 0; ; offset += 100) {
      const page = await accountMembershipPage(clerkUserId, offset);
      if (page.data.some(membership => membership.organization.id === clerkOrganizationId)) return true;
      if (page.data.length < 100) return false;
    }
  }
};

export async function authorizeAutomationMemberOrganization(orgId: string, authorization: AutomationMemberAuthorization, dependencies: AutomationEmailAuthorizationDependencies = emailAuthorizationDependencies): Promise<void> {
  let currentOrganizationId: string;
  try { currentOrganizationId = await dependencies.organizationIdForClerk(authorization.clerkOrganizationId); }
  catch { throw new AutomationEmailAuthorizationUnavailableError(); }
  if (currentOrganizationId !== orgId) throw new Error("Agent owner organization no longer matches its approved Clerk organization.");
  let member: boolean;
  for (let attempt = 0; ; attempt++) {
    try { member = await dependencies.isMember(authorization); break; }
    catch (cause) {
      const delay = membershipReadRetryDelay(cause, attempt);
      if (delay === null || attempt >= 3) throw new AutomationEmailAuthorizationUnavailableError();
      // Retry only this authorization read. Never repeat the model step,
      // credential submission or website action to recover a membership read.
      try { await (dependencies.wait ?? wait)(delay); }
      catch { throw new AutomationEmailAuthorizationUnavailableError(); }
    }
  }
  if (!member) throw new Error("The agent owner no longer belongs to this organization.");
}
