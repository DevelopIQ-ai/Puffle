import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function DrivesPage({ searchParams }: { searchParams: Promise<ProductSearchParams> }) {
  return <AddressableConsolePage initialView="drives" returnBackUrl="/drives" searchParams={searchParams} />;
}
