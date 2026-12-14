import { organizationBillingMode, type OrganizationBillingMode } from "@puffle/memory";

const authenticDecisions = new WeakSet<object>();

export interface BillingPolicyDecision {
  readonly orgId: string;
  readonly actionId: string;
  readonly mode: OrganizationBillingMode;
}

export interface BillingPolicyResolver {
  (orgId: string, actionId: string): Promise<BillingPolicyDecision>;
  bypass(orgId: string, actionId: string): BillingPolicyDecision;
}

export class BillingPolicyUnavailableError extends Error {
  readonly code = "billing_policy_unavailable";
  readonly retryable = true;

  constructor() {
    super("billing policy is temporarily unavailable");
    this.name = "BillingPolicyUnavailableError";
  }
}

export function createBillingPolicyResolver(
  lookup: (orgId: string) => Promise<OrganizationBillingMode>
): BillingPolicyResolver {
  const mint = (orgId: string, actionId: string, mode: OrganizationBillingMode): BillingPolicyDecision => {
    const decision: BillingPolicyDecision = Object.freeze({ orgId, actionId, mode });
    authenticDecisions.add(decision);
    return decision;
  };
  const resolve = async (orgId: string, actionId: string) => {
    let mode: OrganizationBillingMode;
    try {
      mode = await lookup(orgId);
    } catch {
      throw new BillingPolicyUnavailableError();
    }
    return mint(orgId, actionId, mode);
  };
  resolve.bypass = (orgId: string, actionId: string) => mint(orgId, actionId, "meter-only");
  return resolve;
}

export function assertBillingPolicyDecision(
  decision: BillingPolicyDecision,
  orgId: string,
  actionId: string
): void {
  if (!authenticDecisions.has(decision) || decision.orgId !== orgId || decision.actionId !== actionId) {
    throw new Error("billing policy decision does not belong to this organization action");
  }
}

/** Uncached control-plane lookup used once at each managed inference action. */
export const resolveOrganizationBillingPolicy = createBillingPolicyResolver(organizationBillingMode);
