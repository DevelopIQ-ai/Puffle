import { requireConsoleUser } from "@/lib/server/require-user";

import { ConsoleApp } from "@/components/console/console-app";
import { OnboardingGate } from "@/components/console/onboarding";
import { OrganizationGate } from "@/components/console/organization-gate";
import type { ConsoleView, SubscriptionSubTab } from "@/lib/console-routes";
import { productReturnUrl, type ProductSearchParams } from "@/lib/product-entry-auth";

export async function AddressableConsolePage({
  initialView,
  returnBackUrl,
  searchParams,
  initialAutomationId,
  initialSubscriptionSubTab
}: {
  initialView: Exclude<ConsoleView, "chats">;
  returnBackUrl: string;
  searchParams: Promise<ProductSearchParams>;
  initialAutomationId?: string;
  initialSubscriptionSubTab?: SubscriptionSubTab;
}) {
  await requireConsoleUser(async () => productReturnUrl(returnBackUrl, await searchParams));
  return (
    <OrganizationGate>
      <OnboardingGate>
        <ConsoleApp
          initialView={initialView}
          initialAutomationId={initialAutomationId}
          initialSubscriptionSubTab={initialSubscriptionSubTab}
        />
      </OnboardingGate>
    </OrganizationGate>
  );
}
