// Self-host has no billing. Replaces workspace-billing.ts in the self-host copy.
const BILLING_OFF = "Paid billing is off in this deployment. No provider checkout or funding change was requested.";

export async function billingStatus(_orgId: string): Promise<{ bypassed: true }> {
  return { bypassed: true };
}

export const billingCapabilityNotes = { mutationsAvailableInChat: [] as string[], rule: "Paid billing is off in this deployment. There is no balance, plan or checkout." };

export function checkoutAmount(amount: string): string {
  return amount;
}

export async function prepareBillingCheckout(_orgId: string, _kind: string, _amount: string): Promise<Record<string, unknown>> {
  return { ok: false, error: "billing_bypassed", instruction: BILLING_OFF };
}
