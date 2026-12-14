/** Trusted operator entry, bundled separately from the product runtime. Private plans contain credentials. */
import {
  planNativeAccount,
  nativeAccountPlanSummary as summarize,
  verifyNativeIssuerMetadata as verify,
  MigrationProjectionError,
  type PrivateNativeAccountPlan,
} from "./migration-plan.ts";
import { discoverNativeMigrationIssuer as discover } from "./migration-discovery.ts";

export { planNativeAccount, MigrationProjectionError };
export { prepareNativeAccount, prepareManagedGitHubAccount } from "./migration-account.ts";
// Plans crossing the standalone bundle boundary are plain private data, never
// Effect or Redacted objects. These APIs remain operator-only, outside model tools.
export const nativeAccountPlanSummary = (plan: unknown) => summarize(plan as PrivateNativeAccountPlan);
export const verifyNativeIssuerMetadata = (plan: unknown, metadata: unknown) => verify(plan as PrivateNativeAccountPlan, metadata);
export const discoverNativeMigrationIssuer = (plan: unknown) => discover(plan as PrivateNativeAccountPlan);
