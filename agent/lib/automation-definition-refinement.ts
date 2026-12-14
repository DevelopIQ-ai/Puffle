import type { AutomationDefinitionOwner } from "@puffle/memory";
import { isAutomationPrincipal } from "./automation-run-auth.ts";
import { memberId, type OrgCaller } from "./org.ts";

interface PrincipalLike { attributes?: Record<string, unknown> }

function directAutomationIdentity(orgId: string, principal: unknown): {
  automationId: string;
  runId: string;
  owner: AutomationDefinitionOwner;
} {
  if (!isAutomationPrincipal(principal)) throw new Error("verified agent identity is required");
  const attributes = (principal as PrincipalLike).attributes!;
  if (attributes.orgId !== orgId || attributes.automationRevisionId !== "direct") {
    throw new Error("direct agent identity does not match this workspace");
  }
  const automationId = attributes.automationId;
  const runId = attributes.runId;
  const principalId = attributes.automationInferencePrincipalId;
  const clerkOrganizationId = attributes.automationInferenceClerkOrganizationId;
  if (
    typeof automationId !== "string" || !automationId ||
    typeof runId !== "string" || !runId ||
    typeof principalId !== "string" || !principalId ||
    typeof clerkOrganizationId !== "string" || !clerkOrganizationId
  ) {
    throw new Error("direct agent identity is incomplete");
  }
  return { automationId, runId, owner: { principalId, clerkOrganizationId } };
}

/** Extracts only the automation identity carried by verified session auth. */
export function directAutomationRefinementIdentity(orgId: string, principal: unknown): {
  automationId: string;
  runId: string;
  owner: AutomationDefinitionOwner;
} {
  return directAutomationIdentity(orgId, principal);
}

/** Identifies the direct automation that started a session after a person replies in it. */
export function directAutomationSessionIdentity(
  orgId: string,
  auth: { initiator?: unknown; current?: unknown }
): { automationId: string; owner: AutomationDefinitionOwner } {
  const { automationId, owner } = directAutomationIdentity(orgId, auth.initiator);
  return { automationId, owner };
}

/** A human reply uses human access, not the unattended run's saved connection. */
export function directAutomationOwnerFollowUp(caller: OrgCaller, auth: { initiator?: unknown; current?: unknown }): { agentId: string } | undefined {
  if (caller.principalType !== "user" || isAutomationPrincipal(auth.current)) return undefined;
  try {
    const identity = directAutomationSessionIdentity(caller.orgId, auth);
    return identity.owner.principalId === memberId(caller) && identity.owner.clerkOrganizationId === caller.clerkOrganizationId
      ? { agentId: identity.automationId } : undefined;
  } catch { return undefined; }
}
