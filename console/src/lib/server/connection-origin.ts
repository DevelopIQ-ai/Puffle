import { authProvider } from "../../../../agent/lib/auth-provider";
import { selfhostAuthUrlOptions } from "./selfhost/url";

/** Vercel can expose the deployment hostname in request.url even when the
 * browser is on the branch alias. Keep sign-in callbacks on that alias only
 * when it matches the deployment's own configured branch hostname. */
export function connectionRequestOrigin(request: Request, env: NodeJS.ProcessEnv = process.env): string {
  if (authProvider(env) === "selfhost") return selfhostAuthUrlOptions(env).baseURL;
  const fallback = new URL(request.url).origin;
  // Next dev can report localhost internally when the browser uses 127.0.0.1.
  // OAuth providers require the exact registered callback, so use the trusted
  // operator configuration for loopback development rather than request headers.
  if (env.NODE_ENV === "development" && env.PUFFLE_PUBLIC_URL?.trim()) {
    try {
      const local = new URL(env.PUFFLE_PUBLIC_URL.trim());
      if (local.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(local.hostname)
        && !local.username && !local.password) return local.origin;
    } catch { /* Invalid local configuration retains the request origin. */ }
  }
  const branch = env.VERCEL_BRANCH_URL?.trim();
  if (env.VERCEL_ENV !== "preview" || !branch) return fallback;
  try {
    const origin = new URL(`https://${branch}`);
    if (origin.host !== branch || origin.pathname !== "/" || origin.search || origin.hash) return fallback;
    if (request.headers.get("origin") === origin.origin || request.headers.get("x-forwarded-host") === branch) {
      return origin.origin;
    }
  } catch { /* Invalid deployment configuration retains the request origin. */ }
  return fallback;
}
