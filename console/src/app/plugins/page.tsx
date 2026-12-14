import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function PluginsPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  return <AddressableConsolePage initialView="connections" returnBackUrl="/plugins" searchParams={searchParams} />;
}
