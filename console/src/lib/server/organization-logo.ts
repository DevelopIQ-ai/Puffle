import { getDomain } from "tldts";

/**
 * A new organization's logo, guessed from where its founder's email lives.
 *
 * Nobody uploads a logo during onboarding, and a workspace head with initials
 * in a coloured square reads as unfinished. A company address says which site
 * the company is, and that site serves its own mark, so the icon is fetched
 * once and handed to Clerk as the organization's logo. A personal address at a
 * mail provider says nothing about the company and is skipped.
 *
 * The console never connects to the company site itself. The founder picked
 * the address, so the domain is theirs to choose, and a server that fetches
 * whatever host a user names can be pointed at anything on its own network.
 * Google's favicon service does the fetching instead: the only host this code
 * talks to is gstatic's, fixed, with the domain as a query parameter and
 * redirects refused. Every step is best effort: an organization without a
 * logo is fine, an organization that failed to be created because of one is
 * not.
 */

const FREE_MAIL = new Set([
  "aol.com",
  "fastmail.com",
  "gmail.com",
  "googlemail.com",
  "gmx.com",
  "hey.com",
  "hotmail.com",
  "icloud.com",
  "live.com",
  "mail.com",
  "me.com",
  "msn.com",
  "outlook.com",
  "pm.me",
  "proton.me",
  "protonmail.com",
  "yahoo.com",
  "yandex.com",
  "zoho.com"
]);

const MAX_LOGO_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 2500;
const FAVICON_SERVICE = "https://t3.gstatic.com/faviconV2";

/** The company site behind an email address, or null when it is a mail provider's. */
export function logoDomainFor(email: string | null | undefined): string | null {
  if (email === null || email === undefined) return null;
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  const host = email.slice(at + 1).trim().toLowerCase();
  if (host.length === 0 || !host.includes(".")) return null;
  const apex = getDomain(host);
  if (apex === null || FREE_MAIL.has(apex)) return null;
  return apex;
}

/** The favicon service's address for a site's mark at logo size. */
export function organizationLogoUrl(domain: string): string {
  const url = new URL(FAVICON_SERVICE);
  url.searchParams.set("client", "SOCIAL");
  url.searchParams.set("type", "FAVICON");
  url.searchParams.set("fallback_opts", "TYPE,SIZE,URL");
  url.searchParams.set("url", `https://${domain}`);
  url.searchParams.set("size", "128");
  return url.toString();
}

/** The site's mark as a file Clerk can take, or null when the service has none. */
export async function fetchOrganizationLogo(
  domain: string,
  fetchImpl: typeof fetch = fetch
): Promise<File | null> {
  try {
    const response = await fetchImpl(organizationLogoUrl(domain), {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (!response.ok) return null;
    const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (!type.startsWith("image/")) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_LOGO_BYTES) return null;
    const extension = type === "image/svg+xml" ? "svg" : type.replace("image/", "").replace("x-icon", "ico");
    return new File([bytes], `logo.${extension}`, { type });
  } catch {
    return null;
  }
}

/** The largest logo an admin may upload, after the browser has already shrunk it. */
export const MAX_UPLOADED_LOGO_BYTES = 2 * 1024 * 1024;

/** Image kinds Clerk takes as a logo, told apart by their first bytes. */
const UPLOADED_LOGO_KINDS: readonly { type: string; extension: string; matches: (bytes: Uint8Array) => boolean }[] = [
  {
    type: "image/png",
    extension: "png",
    matches: (bytes) => bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  },
  {
    type: "image/jpeg",
    extension: "jpg",
    matches: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  },
  {
    type: "image/webp",
    extension: "webp",
    matches: (bytes) => ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 12) === "WEBP"
  }
];

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

/**
 * The logo an admin uploaded, as a file Clerk can take, or null when it is not
 * one. The request sends base64 bytes; the type is read from the bytes
 * themselves rather than trusted from the request, so only a real PNG, JPEG or
 * WebP image within the size limit gets through.
 */
export function parseUploadedLogo(value: unknown): File | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value.length > Math.ceil(MAX_UPLOADED_LOGO_BYTES / 3) * 4) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = new Uint8Array(Buffer.from(value, "base64"));
  if (bytes.byteLength < 12 || bytes.byteLength > MAX_UPLOADED_LOGO_BYTES) return null;
  const kind = UPLOADED_LOGO_KINDS.find((candidate) => candidate.matches(bytes));
  if (kind === undefined) return null;
  return new File([bytes], `logo.${kind.extension}`, { type: kind.type });
}
