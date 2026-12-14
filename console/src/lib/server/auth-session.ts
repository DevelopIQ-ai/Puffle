// Self-host reads its own account session. Replaces auth-session.ts in the self-host copy.
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { mintSelfhostSessionToken } from "../../../../agent/lib/selfhost-session";
import { safeReturnBackUrl } from "../selfhost-return-url";
import { selfhostConsoleSession } from "./selfhost/session";

export interface ConsoleAuthSession {
  userId: string | null;
  orgId: string | null;
  orgRole: string | null;
  orgPermissions: string[];
  sessionClaims: null;
  has: (input: { role?: string; permission?: string }) => boolean;
  redirectToSignIn: (options?: { returnBackUrl?: string | URL | null }) => never;
}

export async function consoleAuthSession(): Promise<ConsoleAuthSession> {
  const session = await selfhostConsoleSession(new Headers(await headers()));
  return {
    userId: session?.userId ?? null,
    orgId: session?.orgId ?? null,
    orgRole: session?.orgRole ?? null,
    orgPermissions: session?.orgPermissions ?? [],
    sessionClaims: null,
    has: session?.has ?? (() => false),
    redirectToSignIn: ({ returnBackUrl } = {}) => {
      const target = returnBackUrl instanceof URL
        ? `${returnBackUrl.pathname}${returnBackUrl.search}${returnBackUrl.hash}` : returnBackUrl;
      return redirect(`/sign-in?returnBackUrl=${encodeURIComponent(safeReturnBackUrl(target ?? undefined))}`);
    }
  };
}

export async function consoleSessionBearer(_options?: { expiresInSeconds?: number }): Promise<string | null> {
  const session = await selfhostConsoleSession(new Headers(await headers()));
  return session === null ? null : mintSelfhostSessionToken({
    userId: session.userId,
    authOrganizationId: session.orgId,
    authSessionId: session.sessionId
  });
}

/** Unverified transport metadata for refresh timing, never authentication or scope. */
export function sessionBearerClaims(token: string): { exp?: unknown } | null {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
    return payload !== null && typeof payload === "object" ? payload : null;
  } catch {
    return null;
  }
}
