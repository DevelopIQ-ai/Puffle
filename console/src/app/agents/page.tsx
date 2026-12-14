import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function AgentsPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  return <AddressableConsolePage initialView="automations" returnBackUrl="/agents" searchParams={searchParams} />;
}
