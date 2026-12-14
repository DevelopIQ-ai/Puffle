import { executorOAuthCallbackUrl } from "./executor-oauth-public.ts";

export const OAUTH_CLIENT_METADATA_PATH = "/.well-known/oauth-client.json";

/** Public application identity, with no tenant data or credentials. */
export function oauthClientMetadata(env: NodeJS.ProcessEnv = process.env) {
  const callback = executorOAuthCallbackUrl(undefined, env);
  const configured = env.PUFFLE_PUBLIC_URL?.trim() || env.PUFFLE_EXECUTOR_ENROLL_URL?.trim()
    || (env.VERCEL_URL?.trim() ? `https://${env.VERCEL_URL.trim()}` : null);
  if (!configured || !callback) return null;
  try {
    const url = new URL(configured);
    if (url.protocol !== "https:" || url.username || url.password
      || url.hostname === "localhost" || url.hostname.endsWith(".localhost")) return null;
    const callbackUrl = new URL(callback);
    if (callbackUrl.protocol !== "https:") return null;
    const origin = callbackUrl.origin;
    return {
      client_id: `${origin}${OAUTH_CLIENT_METADATA_PATH}`,
      client_name: "Puffle",
      client_uri: origin,
      redirect_uris: [callback],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    };
  } catch {
    return null;
  }
}

/** Only offer CIMD when our published document approves this exact callback. */
export function oauthClientMetadataUrl(callback: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  const metadata = oauthClientMetadata(env);
  return callback !== null && metadata?.redirect_uris.includes(callback) ? metadata.client_id : null;
}

/** The rollout flag controls new clients, never validation of saved clients. */
export function newOAuthClientMetadataUrl(callback: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  return env.PUFFLE_OAUTH_CIMD_ENABLED === "1" ? oauthClientMetadataUrl(callback, env) : null;
}
