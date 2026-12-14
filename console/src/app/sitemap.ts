import type { MetadataRoute } from "next";
import { publicDocs } from "@/lib/docs/source";

export default function sitemap(): MetadataRoute.Sitemap {
  if (process.env.VERCEL_ENV === "preview") return [];
  return [
    { url: "https://puffle.ai" },
    ...publicDocs().map(({ url }) => ({ url: `https://puffle.ai${url}` })),
  ];
}
