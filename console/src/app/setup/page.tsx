import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function SetupPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  return <AddressableConsolePage initialView="setup" returnBackUrl="/setup" searchParams={searchParams} />;
}
