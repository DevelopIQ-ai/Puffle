import { sessionComputerCutoverActive } from "@puffle/memory";
import { requireOrgCaller, type OrgScopedContext } from "./org.ts";
import { resolveSandboxBackendChoice } from "./sandbox-backend.ts";
import { cloudBrowserEnabled } from "./browser-cloud.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";

export interface BrowserHarnessRuntimeStatus {
  mode: "puffle-script-executor";
  access: { sameSessionComputer: true; personalSignedInProfile: true };
  inference: { location: "puffle-runtime"; vmCredential: false };
  stableEligibility: { eligible: boolean; reason: string | null };
  capacity: { state: "ready" | "busy" | "unavailable" | "unknown-stale"; checkedAt: string };
}

interface BrowserHarnessStatusDependencies {
  computerConfigured?: () => boolean;
  computerEnabled?: (orgId: string) => boolean;
  admissionEnabled?: () => boolean;
  cutoverActive?: (orgId: string) => Promise<boolean>;
  now?: () => Date;
}

function deploymentComputerConfigured(): boolean {
  if (cloudBrowserEnabled()) return true;
  try {
    return resolveSandboxBackendChoice() === "daytona";
  } catch {
    return false;
  }
}

function deploymentComputerAdmissionEnabled(): boolean {
  return process.env.PUFFLE_SESSION_COMPUTERS_ENABLED === "1";
}

function deploymentComputerEnabled(orgId: string): boolean {
  if (!deploymentComputerConfigured() || orgId === "org-zero") return false;
  const allowed = (process.env.PUFFLE_COMPUTER_ORGS ?? "")
    .split(",")
    .map(entry => entry.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes("*") || allowed.includes(orgId.toLowerCase());
}

/** Point-in-time inspection only. This never reserves capacity or starts external work. */
export async function browserHarnessRuntimeStatus(
  ctx: OrgScopedContext,
  orgId: string,
  dependencies: BrowserHarnessStatusDependencies = {}
): Promise<BrowserHarnessRuntimeStatus> {
  const checkedAt = (dependencies.now ?? (() => new Date()))();
  const caller = requireOrgCaller(ctx);
  if (caller.orgId !== orgId) throw new Error("browser readiness organization does not match the verified caller");
  const deploymentConfigured = (dependencies.computerConfigured ?? deploymentComputerConfigured)();
  const admitted = (dependencies.admissionEnabled ?? deploymentComputerAdmissionEnabled)();
  const orgEnabled = (dependencies.computerEnabled ?? deploymentComputerEnabled)(orgId);
  const cutoverActive = deploymentConfigured && admitted && orgEnabled
    ? await (dependencies.cutoverActive ?? ((verifiedOrgId: string) => (
      withTenantBillingScope(verifiedOrgId, sessionComputerCutoverActive)
    )))(orgId).catch(() => false)
    : false;
  const base = {
    mode: "puffle-script-executor" as const,
    access: { sameSessionComputer: true as const, personalSignedInProfile: true as const },
    inference: { location: "puffle-runtime" as const, vmCredential: false as const }
  };
  const reason = !deploymentConfigured
    ? "session computers are not configured on this Puffle deployment"
    : !admitted
      ? "session computers are not activated until keyed billing is migrated"
      : !orgEnabled
        ? "this organization has no session computer"
        : !cutoverActive
          ? "session computer billing cutover is not active for this organization"
        : null;
  const eligible = reason === null;
  return {
    ...base,
    stableEligibility: { eligible, reason },
    capacity: { state: eligible ? "ready" : "unavailable", checkedAt: checkedAt.toISOString() }
  };
}

export { channelRuntimeStatuses, type ChannelRuntimeStatus } from "./channel-runtime.ts";

export { billingStatus } from "./workspace-billing.ts";
