import type { ToolContext } from "eve/tools";
import { recordSessionOwner, sessionComputerOwner, sessionOwnerIdentity } from "@puffle/memory";
import { authorizeAutomationBrowser, isAutomationPrincipal } from "./automation-run-auth";
import { computerAllowed, computerConfigured, computerEnabled, sessionComputerAdmissionEnabled } from "./computer";
import { cloudBrowserEnabled } from "./browser-cloud.ts";
import { browserLoginOwnerMatches } from "./browser-login-owner.ts";
import { requireOrgCaller } from "./org";
import { revalidateSelfhostCaller } from "./selfhost-member-scope.ts";
import { automationComputerSessionId, directAutomationComputerSessionId, sessionComputerIdentity } from "./sandbox-scope";

export async function authorizedComputerIdentity(ctx: ToolContext, options?: { allowReadOnly?: boolean; browserOnly?: boolean }) {
  const browserOnly = options?.browserOnly === true && cloudBrowserEnabled();
  if (!browserOnly && !computerConfigured()) throw new Error("this deployment has no computer: set DAYTONA_API_KEY and PUFFLE_SANDBOX_BACKEND=daytona");
  if (!ctx.session.id) throw new Error("browser session identity is missing");
  const caller = await revalidateSelfhostCaller(ctx, requireOrgCaller(ctx));
  const { orgId } = caller;
  const principal = ctx.session.auth.current;
  const automationId = principal?.attributes?.automationId;
  const automation = isAutomationPrincipal(principal) && typeof automationId === "string";
  /* A delegated task session drives the root session's computer and browser:
     the member's signed-in websites live there, and the member can watch the
     work in the same Computer pane. */
  let sessionId = ctx.session.parent?.rootSessionId ?? ctx.session.id;
  let automationAuthorization: { clerkUserId: string; clerkOrganizationId: string } | undefined;
  if (automation) {
    const authorization = await authorizeAutomationBrowser(orgId, principal);
    automationAuthorization = authorization;
    sessionId = principal!.attributes?.automationRevisionId === "direct"
      ? directAutomationComputerSessionId(orgId, principal!.attributes.runId as string)
      : automationComputerSessionId(orgId, automationId, authorization.clerkUserId);
    await recordSessionOwner(sessionId, orgId, principal!.principalId);
  }
  const owner = await sessionComputerOwner(sessionId);
  if (owner === null || owner.tenantId !== orgId) throw new Error("this browser action has no verified owner for the current session");
  if (!sessionComputerAdmissionEnabled()) throw new Error("session computers are not activated until keyed billing is migrated");
  if (!(browserOnly ? computerAllowed(orgId) : computerEnabled(orgId))) throw new Error("this org has no computer");
  const needsProfileOwner = cloudBrowserEnabled() && !automation;
  const profileOwner = needsProfileOwner ? await sessionOwnerIdentity(sessionId) : null;
  if (needsProfileOwner && (profileOwner?.tenantId !== orgId || !profileOwner.principalId)) {
    throw new Error("this browser session has no verified profile owner");
  }
  if (needsProfileOwner
      && (caller.principalType !== "user" || !browserLoginOwnerMatches(profileOwner, caller))) {
    throw new Error("this actor is not the verified private browser owner");
  }
  const savedLoginOwnerId = cloudBrowserEnabled() && automation
    ? automationAuthorization && `clerk:${automationAuthorization.clerkUserId}`
    : undefined;
  return {
    orgId,
    sessionId,
    identity: sessionComputerIdentity(orgId, sessionId, owner.generation),
    memberKey: savedLoginOwnerId ?? (needsProfileOwner ? caller.principalId : sessionId),
    ...(savedLoginOwnerId && principal ? { automationPrincipal: principal } : {}),
    memberCountry: caller.memberCountry ?? null
  };
}
