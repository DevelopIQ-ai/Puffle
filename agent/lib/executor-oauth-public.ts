/** The Puffle endpoint that a provider returns to after browser authorization. */
export function executorOAuthCallbackUrl(
  explicitOrigin?: string,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const configured = explicitOrigin?.trim() || env.PUFFLE_PUBLIC_URL?.trim();
  const enrollment = env.PUFFLE_EXECUTOR_ENROLL_URL?.trim();
  const vercel = env.VERCEL_URL?.trim();
  const origin = configured
    ?? urlOrigin(enrollment)
    ?? (vercel ? `https://${vercel}` : env.NODE_ENV === "production" ? null : "http://localhost:3000");
  if (origin === null) return null;
  try {
    return new URL("/api/connections/oauth/callback", new URL(origin).origin).toString();
  } catch {
    return null;
  }
}

function urlOrigin(value: string | undefined): string | null {
  if (value === undefined || value.length === 0) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** Which operator-held confidential OAuth app signs a provider's users in. */
export interface ManagedOAuthClient {
  /** `PUFFLE_<env>_OAUTH_CLIENT_ID`, `_CLIENT_SECRET` and `_REDIRECT_URIS`. */
  readonly env: "X";
}
