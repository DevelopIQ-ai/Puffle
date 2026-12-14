import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function SettingsPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  return <AddressableConsolePage initialView="organization" returnBackUrl="/settings" searchParams={searchParams} />;
}
