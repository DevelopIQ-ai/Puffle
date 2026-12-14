// Self-host has no billing. Replaces model-metering.ts in the self-host copy.
import { configureManagedModelBilling, noopManagedModelBilling } from "./model-routing.ts";

export function configureDefaultManagedModelBilling(): void {
  configureManagedModelBilling(noopManagedModelBilling);
}
