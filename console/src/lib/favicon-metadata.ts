import type { Metadata } from "next";

type FaviconEnvironment = {
  VERCEL_ENV?: string;
  NODE_ENV?: string;
};

const ICON_REVISION = "puffle-filled-1";
const favicon = `/favicon.ico?v=${ICON_REVISION}`;
const apple = [{ url: `/apple-touch-icon.png?v=${ICON_REVISION}`, sizes: "180x180", type: "image/png" }];

/** Non-production tabs retain their environment color; production adapts to the browser theme. */
export function faviconMetadata(environment: FaviconEnvironment): Metadata["icons"] {
  const deployment = environment.VERCEL_ENV ?? environment.NODE_ENV;

  return {
    icon: [
      { url: favicon, type: "image/x-icon" },
      ...(deployment === "preview" || deployment === "development"
        ? []
        : [{ url: `/favicon.svg?v=${ICON_REVISION}`, type: "image/svg+xml", sizes: "any" }])
    ],
    shortcut: favicon,
    apple
  };
}
