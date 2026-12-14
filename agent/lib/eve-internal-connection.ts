type Environment = Readonly<Record<string, string | undefined>>;

export interface EveInternalConnection {
  readonly host: string;
  readonly bearer: string;
}

/**
 * The platform-owned route trusted background workers reach, without naming a
 * credential. Callers that authenticate per request (recovery capabilities
 * bound to a claim, a fresh clerk token) need only the destination.
 */
export function eveInternalHost(env: Environment = process.env): string | null {
  const configured = env.PUFFLE_EVE_INTERNAL_URL?.trim();
  if (configured) return safeEveHost(configured);
  const vercelHost = env.VERCEL_URL?.trim();
  if (vercelHost) return safeEveHost(`https://${vercelHost}`);
  if (env.NODE_ENV !== "development") return null;
  const port = env.PORT ?? "3000";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535) return null;
  return `http://127.0.0.1:${port}`;
}

/** Resolves the platform-owned route used by trusted background workers. */
export function eveInternalConnection(env: Environment = process.env): EveInternalConnection | null {
  const bearer = env.PUFFLE_GATEWAY_TOKEN?.trim();
  if (!bearer) return null;
  const host = eveInternalHost(env);
  return host === null ? null : { host, bearer };
}

function safeEveHost(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.protocol === "https:") return url.origin;
    if (url.protocol !== "http:") return null;
    return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname) ? url.origin : null;
  } catch {
    return null;
  }
}
