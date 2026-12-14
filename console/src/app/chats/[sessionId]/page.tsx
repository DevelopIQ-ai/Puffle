import { requireConsoleUser } from "@/lib/server/require-user";
import { consoleAuthSession } from "@/lib/server/auth-session";
import { callerReadsChat, chatPublished } from "@/lib/server/published-chat";
import { singleTenantMode } from "@puffle/memory";
import { ConsoleApp } from "@/components/console/console-app";
import { OnboardingGate } from "@/components/console/onboarding";
import { OrganizationGate } from "@/components/console/organization-gate";
import { PublicChatView } from "@/components/console/public-chat-view";
import { productReturnUrl, type ProductSearchParams } from "@/lib/product-entry-auth";

const published = (chatId: string) => chatPublished(chatId).catch(() => false);

export default async function ChatPage({ params, searchParams }: { params: Promise<{ sessionId: string }>; searchParams: Promise<ProductSearchParams> }) {
  const { sessionId } = await params;
  const chatId = decodeURIComponent(sessionId);
  const query = await searchParams;
  const { userId } = await consoleAuthSession();
  // A published chat reads without signing in. Anyone outside the chat's own
  // workspace sees the same read-only page, with a way to copy it into theirs.
  if (userId === null && await published(chatId)) return <PublicChatView sessionId={chatId} signedIn={false} />;
  await requireConsoleUser(async () => productReturnUrl(`/chats/${encodeURIComponent(chatId)}`, query));
  if (!await callerReadsChat(chatId).catch(() => false) && await published(chatId)) {
    return (
      <OrganizationGate singleTenant={singleTenantMode()} returnTo={`/chats/${encodeURIComponent(chatId)}?copy=1`}>
        <OnboardingGate>
          <PublicChatView sessionId={chatId} signedIn copyOnOpen={query.copy === "1"} />
        </OnboardingGate>
      </OrganizationGate>
    );
  }
  return (
    <OrganizationGate singleTenant={singleTenantMode()}>
      <OnboardingGate>
        <ConsoleApp initialChatId={chatId} />
      </OnboardingGate>
    </OrganizationGate>
  );
}
