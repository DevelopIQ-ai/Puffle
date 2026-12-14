import { notFound } from "next/navigation";
import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import { agentSectionForSegment } from "@/lib/console-routes";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

/** One of an agent's own pages: its Activity, Settings or Usage. */
export default async function AgentSectionPage({ params, searchParams }: { params: Promise<{ id: string; section: string }>; searchParams: Promise<ProductSearchParams> }) {
  const { id, section } = await params;
  if (agentSectionForSegment(section) === null) notFound();
  const decoded = decodeURIComponent(id);
  const automationId = decoded.startsWith("id:") ? decoded.slice(3) : decoded;
  return <AddressableConsolePage initialView="automations" initialAutomationId={automationId} returnBackUrl={`/agents/${encodeURIComponent(decoded)}/${section}`} searchParams={searchParams} />;
}
