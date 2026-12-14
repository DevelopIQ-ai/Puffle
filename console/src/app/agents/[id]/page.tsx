import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function AgentDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<ProductSearchParams> }) {
  const { id } = await params;
  const decoded = decodeURIComponent(id);
  const automationId = decoded.startsWith("id:") ? decoded.slice(3) : decoded;
  return <AddressableConsolePage initialView="automations" initialAutomationId={automationId} returnBackUrl={`/agents/${encodeURIComponent(decoded)}`} searchParams={searchParams} />;
}
