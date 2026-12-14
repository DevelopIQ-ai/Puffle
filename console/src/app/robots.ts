import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  if (process.env.VERCEL_ENV === "preview")
    return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: {
      userAgent: "*",
      allow: "/",
      disallow: [
        "/api/",
        "/eve/",
        "/chats",
        "/settings",
        "/plugins",
        "/automations",
        "/agents",
        "/drives",
        "/memory",
        "/pricing",
        "/sign-in",
        "/sign-up",
        "/docs/search-index.json",
      ],
    },
    sitemap: "https://puffle.ai/sitemap.xml",
  };
}
