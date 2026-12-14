/**
 * Where this deployment's console answers, as an origin: what a link back into
 * Puffle has to start with. A Preview deployment links to itself, production
 * links to the app, and a deployment that cannot tell offers no origin at all
 * rather than a link into somewhere else.
 */

import { HOSTED_CONSOLE_ORIGIN } from "./edition-console-origin.ts";

export function consoleFetchUrl(url: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!url.startsWith("/")) return url;
  const origin = consoleOrigin(env);
  const localComputer = env.PUFFLE_DEV_SANDBOX === "justbash";
  if (!localComputer && (origin === null || ["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "[::]"].includes(new URL(origin).hostname) || new URL(origin).hostname.endsWith(".localhost"))) {
    throw new Error("Local blob downloads on remote computers require PUFFLE_PUBLIC_URL reachable from that computer.");
  }
  if (origin !== null) return `${origin}${url}`;
  const port = env.PUFFLE_CONSOLE_PORT ?? "2000";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("PUFFLE_CONSOLE_PORT must be a valid TCP port.");
  }
  return `http://127.0.0.1:${port}${url}`;
}

export function consoleOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.PUFFLE_PUBLIC_URL?.trim();
  const vercelHost = env.VERCEL_BRANCH_URL?.trim() || env.VERCEL_URL?.trim();
  const environment = env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV;
  const candidate = configured || (environment === "production" && HOSTED_CONSOLE_ORIGIN ? HOSTED_CONSOLE_ORIGIN : vercelHost ? `https://${vercelHost}` : "");
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}
