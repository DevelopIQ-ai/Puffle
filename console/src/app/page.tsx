import { requireConsoleUser } from "@/lib/server/require-user";
import { singleTenantMode } from "@puffle/memory";
import { ConsoleApp } from "@/components/console/console-app";
import { OnboardingGate } from "@/components/console/onboarding";
import { OrganizationGate } from "@/components/console/organization-gate";
import { productReturnUrl, type ProductSearchParams } from "@/lib/product-entry-auth";

/**
 * The product root always belongs to the console. The public site lives in
 * puffle-next, while Clerk owns the signed-out route into this app.
 */
export default async function ConsolePage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  await requireConsoleUser(async () => productReturnUrl("/", await searchParams));
  return (
    <OrganizationGate singleTenant={singleTenantMode()}>
      <OnboardingGate>
        <ConsoleApp />
      </OnboardingGate>
    </OrganizationGate>
  );
}
