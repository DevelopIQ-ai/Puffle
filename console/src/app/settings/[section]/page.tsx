import { notFound } from "next/navigation";

import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import { consoleViewForPath } from "@/lib/console-routes";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function SettingsSectionPage({ params, searchParams }: { params: Promise<{ section: string }>; searchParams: Promise<ProductSearchParams> }) {
  const requestedSection = (await params).section;
  const path = `/settings/${requestedSection}`;
  const section = consoleViewForPath(path);
  if (section === null) notFound();
  return <AddressableConsolePage initialView={section} returnBackUrl={path} searchParams={searchParams} />;
}
