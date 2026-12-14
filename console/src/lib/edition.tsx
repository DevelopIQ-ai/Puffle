// Self-host has no billing. Replaces edition.tsx in the self-host copy.
import type { BillingState, WorkspaceAccessState } from "@/lib/console-api";
import type { FreePlanNotice } from "@/lib/plan-notice";

export async function getWorkspaceAccess(_signal?: AbortSignal): Promise<WorkspaceAccessState> {
  return { bypassed: true, freePlan: "unavailable", planExpiresAt: null };
}

const ZERO = "0.00";
const NO_TOKENS = {
  inputTokens: "0",
  cachedInputTokens: "0",
  outputTokens: "0",
  totalTokens: "0",
  measuredCost: ZERO,
  notBilledTokens: "0"
};

const BILLING_OFF: BillingState = {
  freePlan: "unavailable",
  walletHasFunds: true,
  planHasFunds: true,
  balance: { total: ZERO, plan: ZERO, topUp: ZERO, planExpiresAt: null },
  usage: { inference: ZERO, compute: ZERO, hasRecordedUsage: false },
  spend: { since: null, planAmount: ZERO, inference: ZERO, compute: ZERO, total: ZERO, fromPlan: ZERO, fromTopUp: ZERO, charges: [] },
  memberUsage: { members: [], total: NO_TOKENS },
  canViewAllMemberUsage: false,
  canManage: false,
  bypassed: true,
  exemption: "deployment"
};

export async function getBilling(_range?: string, _signal?: AbortSignal): Promise<BillingState> {
  return BILLING_OFF;
}

export async function chooseFreePlan(): Promise<never> {
  throw new Error("Paid billing is off in this deployment.");
}

export function PaidPlanPicker(_props: Record<string, unknown>): null {
  return null;
}

export function SubscriptionPane(_props: Record<string, unknown>): null {
  return null;
}

export function freePlanNotice(_input: Record<string, unknown>): FreePlanNotice | null {
  return null;
}

export function freePlanNoticeScope(_userId: string | null | undefined, _orgId: string | null | undefined): string {
  return "";
}

export function freePlanNoticeIsDismissed(_scope: string, _kind: FreePlanNotice["kind"]): boolean {
  return true;
}

export function dismissFreePlanNotice(_scope: string, _kind: FreePlanNotice["kind"]): void {}

/** Self-host never runs as a Preview, so no tab advances a Preview scheduler. */
export function watchPreviewAutomationTick(..._args: unknown[]): () => void {
  return () => {};
}
