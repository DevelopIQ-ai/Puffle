import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { SelfhostMember } from "@puffle/memory";
import { authProvider, SELFHOST_TOKEN_PREFIX, selfhostClerkPermissions, selfhostClerkRole } from "./auth-provider.ts";
import type { RuntimeSession } from "./auth-session.ts";
import { orgIdForClerk } from "./org-id.ts";

export const SELFHOST_TOKEN_LIFETIME_MS = 120_000;
const PURPOSE = "puffle:runtime-session:v1";
const IDENTIFIER = /^[a-zA-Z0-9_-]{1,128}$/;

interface SelfhostClaims {
  typ: "selfhost-session";
  sub: string;
  org: string;
  sid: string;
  iat: number;
  exp: number;
}

async function sessionKey(): Promise<Buffer> {
  if (!process.env.PUFFLE_AUTH_SECRET) {
    const { ensureDeploymentSecrets } = await import("@puffle/memory");
    await ensureDeploymentSecrets();
  }
  const value = process.env.PUFFLE_AUTH_SECRET ?? "";
  const secret = Buffer.from(value, "base64");
  if (secret.length !== 32 || secret.toString("base64") !== value) {
    throw new Error("PUFFLE_AUTH_SECRET must be 32 bytes of base64.");
  }
  if (secret.equals(Buffer.from(process.env.PUFFLE_CONFIG_KEY ?? "", "base64"))) {
    throw new Error("Authentication and credential encryption require different secrets.");
  }
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), PURPOSE, 32));
}

export async function mintSelfhostSessionToken(input: {
  userId: string;
  authOrganizationId: string;
  authSessionId: string;
}): Promise<string> {
  if (authProvider() !== "selfhost") throw new Error("Self-host authentication is not enabled.");
  if (![input.userId, input.authOrganizationId, input.authSessionId].every((value) => typeof value === "string" && IDENTIFIER.test(value))) {
    throw new Error("Self-host sessions require verified account, workspace and session identifiers.");
  }
  const now = Date.now();
  const claims: SelfhostClaims = { typ: "selfhost-session", sub: input.userId, org: input.authOrganizationId, sid: input.authSessionId, iat: now, exp: now + SELFHOST_TOKEN_LIFETIME_MS };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", await sessionKey(), iv);
  cipher.setAAD(Buffer.from(PURPOSE));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(claims), "utf8"), cipher.final()]);
  return SELFHOST_TOKEN_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64url");
}

export interface SelfhostSessionDependencies {
  memberForSession?: (organizationId: string, userId: string, sessionId: string) => Promise<SelfhostMember | null>;
  organizationId?: typeof orgIdForClerk;
}

export async function selfhostSession(request: Request, dependencies: SelfhostSessionDependencies = {}): Promise<RuntimeSession | null> {
  if (authProvider() !== "selfhost") return null;
  const header = request.headers.get("authorization");
  if (header?.startsWith("Bearer ") !== true) return null;
  const token = header.slice(7).trim();
  if (!token.startsWith(SELFHOST_TOKEN_PREFIX) || token.length > 4096) return null;
  try {
    const encoded = token.slice(SELFHOST_TOKEN_PREFIX.length);
    const bytes = Buffer.from(encoded, "base64url");
    if (bytes.toString("base64url") !== encoded || bytes.length <= 28) return null;
    const decipher = createDecipheriv("aes-256-gcm", await sessionKey(), bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(PURPOSE));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const claims = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")) as SelfhostClaims;
    const now = Date.now();
    if (!claims || claims.typ !== "selfhost-session" || ![claims.sub, claims.org, claims.sid].every((value) => typeof value === "string" && IDENTIFIER.test(value))
      || !Number.isSafeInteger(claims.iat) || !Number.isSafeInteger(claims.exp) || claims.exp <= now
      || claims.iat > now + 5_000 || claims.exp - claims.iat !== SELFHOST_TOKEN_LIFETIME_MS) return null;
    const lookup = dependencies.memberForSession ?? (await import("@puffle/memory")).selfhostSessionMember;
    const member = await lookup(claims.org, claims.sub, claims.sid);
    if (member === null || member.userId !== claims.sub || member.organizationId !== claims.org) return null;
    return {
      orgId: await (dependencies.organizationId ?? orgIdForClerk)(claims.org),
      userId: claims.sub,
      selfhostSessionId: claims.sid,
      clerkOrganizationId: claims.org,
      clerkOrganizationRole: selfhostClerkRole(member.role),
      clerkOrganizationPermissions: selfhostClerkPermissions(member.role),
      clerkOrganizationSlug: null
    };
  } catch {
    return null;
  }
}
