/** Native navigation cannot set Authorization, so hand off the same Clerk JWT briefly. */
const FILE_DOWNLOAD_PATH = /^\/api\/chats\/files\/att_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/download$/iu;
const SESSION_JWT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
export const MAX_COOKIE_TOKEN_LENGTH = 3_800;

function cookieName(url: URL): string {
  return url.protocol === "https:" ? "__Secure-puffle-file-download" : "puffle-file-download";
}

export function cookieValue(request: Request, name: string): string | undefined {
  const prefix = `${name}=`;
  return request.headers.get("cookie")?.split(";").map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
}

export function allowedOrigin(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

/** This is transport only. Clerk must verify the token before any route is authorized. */
export function fileDownloadAuthorization(request: Request): string | null {
  const url = new URL(request.url);
  if (request.method !== "GET" || !FILE_DOWNLOAD_PATH.test(url.pathname)
    || !allowedOrigin(url) || request.headers.has("authorization")) return null;
  const prefix = `${cookieName(url)}=`;
  const value = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
  return value !== undefined && value.length <= MAX_COOKIE_TOKEN_LENGTH && SESSION_JWT.test(value) ? `Bearer ${value}` : null;
}

/** A host-only, HttpOnly cookie for this file only; a normal GET clears it again. */
export function fileDownloadCookie(request: Request, id: string, prepare = false): string | null {
  const url = new URL(request.url);
  const path = `/api/chats/files/${encodeURIComponent(id)}/download`;
  if (!FILE_DOWNLOAD_PATH.test(path) || !allowedOrigin(url)) {
    if (prepare) throw new TypeError("invalid_attachment");
    return null;
  }
  const bearer = prepare ? request.headers.get("authorization")?.match(/^Bearer (.+)$/iu)?.[1] : undefined;
  if (bearer !== undefined && (bearer.length > MAX_COOKIE_TOKEN_LENGTH || !SESSION_JWT.test(bearer))) throw new TypeError("invalid_attachment");
  // Cookie-authenticated callers need no bearer handoff. Clear any older one.
  return `${cookieName(url)}=${bearer ?? ""}; Path=${path}; Max-Age=${bearer === undefined ? 0 : 60}; HttpOnly; SameSite=Strict${url.protocol === "https:" ? "; Secure" : ""}`;
}
