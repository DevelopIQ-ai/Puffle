import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { withReticle } from "@reticlehq/next";
import { withPostHogConfig } from "@posthog/nextjs-config";
import { posthogBuildConfig } from "./posthog-build";
import { requireControlPlaneConfigured } from "@puffle/memory";
import { withEve } from "eve/next";
import { createMDX } from "fumadocs-mdx/next";
import { faviconRewrites } from "./src/lib/favicon-rewrites";
import { agentRouteRedirects } from "./src/lib/agent-route-aliases";
import { assertConsoleAuthProvider } from "../agent/lib/auth-provider";

const consoleRoot = path.dirname(fileURLToPath(import.meta.url));
const consoleEnv = path.join(consoleRoot, ".env.local");
const workspaceEnv = path.resolve(consoleRoot, "..", ".env.local");

// Conductor copies root .env files into each workspace. Next normally only
// reads console/.env.local because this package is its working directory, so
// use the copied root file when no console-specific override exists.
if (!existsSync(consoleEnv) && existsSync(workspaceEnv)) process.loadEnvFile(workspaceEnv);

requireControlPlaneConfigured();

// `vercel env pull` includes the deployment's VERCEL=1 system flag. That file
// is also the console's local development environment, but carrying the flag
// into `next dev` makes framework integrations believe they are already
// running on Vercel. Eve then correctly omits its localhost rewrite and every
// `/eve/v1/*` request falls through to Next's 404 page. NODE_ENV is assigned by
// Next before this config is evaluated, so clear only the false local signal.
if (process.env.NODE_ENV === "development") delete process.env.VERCEL;
assertConsoleAuthProvider();

/**
 * The console is a Next.js server, and eve mounts inside it: `withEve` boots
 * the agent next to `next dev` and rewrites /eve/v1/* over to it, so
 * `useEveAgent` and this app's own route handlers share one origin and one
 * session cookie.
 */
const nextConfig: NextConfig = {
  env: {
    NEXT_PUBLIC_PUFFLE_DEPLOYMENT_COMMIT: process.env.VERCEL_GIT_COMMIT_SHA ?? "local",
    NEXT_PUBLIC_PUFFLE_DEPLOYMENT_ENVIRONMENT: process.env.VERCEL_ENV ?? "development",
    NEXT_PUBLIC_PUFFLE_DEPLOYMENT_URL: process.env.VERCEL_URL ?? ""
  },
  /** The agent root is the repo, one level up, and API routes read its modules. */
  turbopack: { root: path.resolve(consoleRoot, "..") },
  /** The upload function warms OCR after its response; workers require real package paths. */
  serverExternalPackages: ["tesseract.js", "@tesseract.js-data/eng", "@anthropic-ai/claude-agent-sdk"],
  outputFileTracingRoot: path.resolve(consoleRoot, ".."),
  outputFileTracingIncludes: {
    /** Only the connect check runs the Claude SDK here; its native binary is a quarter gigabyte, so no other route carries it. */
    "/api/model-account/claude": ["../node_modules/@anthropic-ai/claude-agent-sdk/**/*", "../node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/**/*"],
    "/api/agents/*/recovery": ["install_browser_harness.sh", "pyproject.toml", "uv.lock", "agent_helpers.py"]
      .map((name) => `../agent/skills/browser_harness/assets/${name}`),
    "/api/chats/attachments": [
      "@tesseract.js-data/eng", "tesseract.js", "tesseract.js-core", "bmp-js", "idb-keyval", "is-url", "node-fetch",
      "regenerator-runtime", "wasm-feature-detect", "zlibjs", "whatwg-url", "tr46", "webidl-conversions"
    ].map((name) => `../node_modules/${name}/**/*`)
  },
  /** Permit an explicitly supplied local preview host without broadening production origins. */
  allowedDevOrigins: (process.env.NEXT_ALLOWED_DEV_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  devIndicators: false,
  /** Preview and local tabs retain /favicon.ico while resolving to a distinct static asset. */
  async rewrites() {
    return faviconRewrites(process.env);
  },
  async redirects() {
    return agentRouteRedirects;
  },
  /**
   * Avatar art is the same for everyone and drawn on every agent row. Without
   * this the browser asks the server about each image again on every page
   * load, and the rows stay blank until the answers arrive.
   */
  async headers() {
    return [{
      source: "/avatars/:path*",
      headers: [{ key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=2592000" }],
    }];
  },
  /**
   * A turn is streamed to the browser through the /eve/v1/* rewrite, and next's
   * proxy aborts a rewritten request that goes 30 seconds without a byte. A
   * turn is a model thinking and tools running, so it is silent for far longer
   * than that, and the abort leaves the browser holding a response that never
   * ends another event: the chat says it is working until the page is reloaded,
   * even though eve finished the turn and stored the answer. Six hours is
   * longer than any turn and still bounded, so a genuinely dead upstream is
   * still let go of.
   */
  experimental: { proxyTimeout: 6 * 60 * 60 * 1_000 }
};

/**
 * Hosted builds compile the agent as their own service, so use the same agent
 * build command as local deployment builds. `withReticle` is dev-only: it adds
 * `data-reticle-source` so a verdict can name a `file:line`, and publishes the
 * bridge pairing token the dev-only SDK connects with. It must be the inner
 * wrapper: it spreads the config it is given, and `withEve` returns an async
 * config function, whose `rewrites()` a spread would silently drop — leaving
 * /eve/v1/* unproxied in dev, so every turn 404s.
 */
const withMDX = createMDX({ macro: false });

const posthogConfig = posthogBuildConfig(process.env);
const eveConfig = withEve(async () => withReticle(await withMDX(nextConfig)), {
  eveRoot: "..",
  eveBuildCommand: "npm run build:agent"
});

// PostHog returns a config function too, so it must wrap Eve rather than be
// spread into Eve's resolved object or its compilation hook would be lost.
export default posthogConfig
  ? withPostHogConfig(async (phase, context) => eveConfig(phase, context), posthogConfig)
  : eveConfig;
