import { open, seal } from "@puffle/memory";
import { cookieValue, allowedOrigin, MAX_COOKIE_TOKEN_LENGTH } from "../file-download-auth";

const FILE_MEDIA_PATH = /^\/api\/chats\/files\/att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/preview$/iu;
const ATTACHMENT_ID = /^att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
/** Playback issues many Range requests over minutes, so the grant outlives one Clerk JWT. */
export const FILE_MEDIA_COOKIE_MAX_AGE = 300;

function mediaCookieName(url: URL): string {
  return url.protocol === "https:" ? "__Secure-puffle-file-media" : "puffle-file-media";
}

/**
 * What a media cookie proves, sealed with the deployment key: the POST that
 * minted it already ran the full caller + read-scope check, so a later GET on
 * the same path trusts the grant without a second Clerk round-trip. Unlike the
 * download handoff it is never cleared on read: a `<video>` element issues
 * repeated Range requests for one play.
 */
export interface FileMediaGrant {
  readonly attachmentId: string;
  readonly orgId: string;
  readonly environment: string;
  readonly owner: { readonly kind: "member" | "service"; readonly principalId: string };
  readonly sourceSessionIds: readonly string[];
  readonly expiresAt: number;
}

const MEDIA_GRANT_VERSION = 1;

/**
 * Mints the route-scoped media cookie for one attachment. The grant is sealed,
 * bounded to this `/preview` path, and expires inside `maxAgeSeconds`; a caller
 * that outlives it simply POSTs for another.
 */
export function fileMediaCookie(
  request: Request,
  grant: Omit<FileMediaGrant, "expiresAt">,
  maxAgeSeconds = FILE_MEDIA_COOKIE_MAX_AGE
): string | null {
  const url = new URL(request.url);
  const path = `/api/chats/files/${encodeURIComponent(grant.attachmentId)}/preview`;
  if (!FILE_MEDIA_PATH.test(path) || !allowedOrigin(url) || !ATTACHMENT_ID.test(grant.attachmentId)
    || grant.sourceSessionIds.length > 16 || grant.sourceSessionIds.some((id) => id.length === 0 || id.length > 256)) {
    throw new TypeError("invalid_attachment");
  }
  const expiresAt = Date.now() + maxAgeSeconds * 1000;
  const sealed = seal(JSON.stringify({ v: MEDIA_GRANT_VERSION, ...grant, expiresAt }));
  if (sealed.length > MAX_COOKIE_TOKEN_LENGTH) throw new TypeError("invalid_attachment");
  return `${mediaCookieName(url)}=${sealed}; Path=${path}; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict${url.protocol === "https:" ? "; Secure" : ""}`;
}

/** The sealed media grant for this exact attachment's `/preview` path, or null. */
export function fileMediaGrant(request: Request, attachmentId: string): FileMediaGrant | null {
  const url = new URL(request.url);
  const expectedPath = `/api/chats/files/${encodeURIComponent(attachmentId)}/preview`;
  if (request.method !== "GET" || url.pathname !== expectedPath || !FILE_MEDIA_PATH.test(url.pathname) || !allowedOrigin(url)) {
    return null;
  }
  const value = cookieValue(request, mediaCookieName(url));
  if (value === undefined || value.length > MAX_COOKIE_TOKEN_LENGTH) return null;
  let grant: FileMediaGrant & { readonly v?: number };
  try {
    grant = JSON.parse(open(value)) as FileMediaGrant & { readonly v?: number };
  } catch {
    return null;
  }
  if (grant.v !== MEDIA_GRANT_VERSION || grant.attachmentId !== attachmentId
    || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(grant.orgId)
    || typeof grant.environment !== "string" || grant.environment.length === 0 || grant.environment.length > 256
    || (grant.owner?.kind !== "member" && grant.owner?.kind !== "service")
    || typeof grant.owner?.principalId !== "string" || grant.owner.principalId.length === 0 || grant.owner.principalId.length > 256
    || !Array.isArray(grant.sourceSessionIds) || grant.sourceSessionIds.length > 16
    || grant.sourceSessionIds.some((id) => typeof id !== "string" || id.length === 0 || id.length > 256)
    || typeof grant.expiresAt !== "number" || grant.expiresAt <= Date.now()
    || grant.expiresAt > Date.now() + FILE_MEDIA_COOKIE_MAX_AGE * 1000 + 60_000) {
    return null;
  }
  return grant;
}
