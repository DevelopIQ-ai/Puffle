// Self-host has no credits, so setup steps carry no reward. Replaces edition.ts in the self-host copy.
import type { SetupBilling } from "./setup";

export const setupBilling: SetupBilling = {
  rewards: false,
  topUpGrantAmount: async () => null,
  grantTopUp: async () => {
    throw new Error("Setup rewards are off in this deployment.");
  }
};
