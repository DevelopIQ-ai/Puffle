import { notFound } from "next/navigation";

import { AddressableConsolePage } from "@/components/console/addressable-console-page";
import { consoleViewForPath, subscriptionSubTabForPath } from "@/lib/console-routes";
import type { ProductSearchParams } from "@/lib/product-entry-auth";

export default async function SettingsSectionPage({ params, searchParams }: { params: Promise<{ section: string[] | string }>; searchParams: Promise<ProductSearchParams> }) {
  const resolved = (await params).section;
  const segments = Array.isArray(resolved) ? resolved : [resolved];
  const path = `/settings/${segments.join("/")}`;
  const section = consoleViewForPath(path);
  if (section === null) notFound();
  const subTab = subscriptionSubTabForPath(path);
  return <AddressableConsolePage initialView={section} initialSubscriptionSubTab={subTab} returnBackUrl={path} searchParams={searchParams} />;
}
