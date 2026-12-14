const HTTP_URL = /https?:\/\/[^\s<>"']+/giu;

export interface LinkPreviewMetadata {
  url: string;
  domain: string;
  title?: string;
  icon?: string;
}

export interface ParsedLinkPreviewMetadata {
  url: string;
  domain: string;
  title?: string;
  iconCandidates: string[];
}

export interface HttpUrlMatch {
  start: number;
  end: number;
  url: string;
  display: string;
}

function trimUrlPunctuation(candidate: string): string {
  let value = candidate;
  while (/[.,!?;:\u2019\u201d]+$/u.test(value)) value = value.slice(0, -1);

  for (;;) {
    const closing = value.at(-1);
    if (closing !== ")" && closing !== "]" && closing !== "}") break;
    const opening = closing === ")" ? "(" : closing === "]" ? "[" : "{";
    const closedCount = [...value].filter((character) => character === closing).length;
    const openCount = [...value].filter((character) => character === opening).length;
    if (closedCount <= openCount) break;
    value = value.slice(0, -1);
  }
  return value;
}

/** Removes punctuation that was used to finish a sentence around a URL. */
export function cleanHttpUrlCandidate(candidate: string): string | null {
  const value = trimUrlPunctuation(candidate);
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const IMAGE_PATH = /\.(?:avif|gif|jpe?g|png|webp)$/iu;

/** The URL when it points at a raster image file over http(s), otherwise null. */
export function imageHttpUrl(candidate: string | undefined): string | null {
  if (candidate === undefined) return null;
  const url = cleanHttpUrlCandidate(candidate);
  if (url === null) return null;
  return IMAGE_PATH.test(new URL(url).pathname) ? url : null;
}

export function bareHttpAnchorUrl(href: string | undefined, display: string | undefined): string | null {
  if (href === undefined || display === undefined) return null;
  const url = cleanHttpUrlCandidate(href);
  return url !== null && cleanHttpUrlCandidate(display) === url ? url : null;
}

/**
 * A second address run straight onto the first, as two links pasted back to
 * back are, starts a link of its own. One inside a query, after `=`, `&`, `?`,
 * `/`, `:`, `(` or `%`, stays part of the link it is in.
 */
const JOINED_URL = /(?<![=&?/:(%])https?:\/\//giu;

export function httpUrlMatches(text: string): HttpUrlMatch[] {
  return [...text.matchAll(HTTP_URL)].flatMap((match) => {
    if (match.index === undefined) return [];
    const raw = match[0];
    const starts = [0, ...[...raw.matchAll(JOINED_URL)].flatMap((joined) => joined.index! > 0 ? [joined.index!] : [])];
    return starts.flatMap((from, index) => {
      const piece = raw.slice(from, starts[index + 1] ?? raw.length);
      const url = cleanHttpUrlCandidate(piece);
      if (url === null) return [];
      const display = trimUrlPunctuation(piece);
      const start = match.index! + from;
      return [{ start, end: start + display.length, display, url }];
    });
  });
}

/**
 * The page each shown image came from, read from the reply that showed them.
 *
 * A reply names a found picture's source as a link. Links to pages come before
 * links straight to image files, since a page is what credits the picture, but
 * a file link still beats no source (a Wikimedia file page ends in `.jpg`). One
 * image takes the first link; several take one link each only when the counts
 * match, because any other pairing would be a guess that could credit the
 * wrong page.
 */
export function imageSourceUrls(replyText: string, imageCount: number): readonly (string | undefined)[] {
  const links = [...new Set(httpUrlMatches(replyText).map((match) => match.url))];
  const pages = links.filter((url) => imageHttpUrl(url) === null);
  if (imageCount === 1) return [pages[0] ?? links[0]];
  if (pages.length === imageCount) return pages;
  if (links.length === imageCount) return links;
  return Array.from({ length: imageCount }, () => undefined);
}

/** A link as its tooltip names it: the address without its scheme, `www.` or a closing slash. */
export function linkAddress(url: string): string {
  try {
    const parsed = new URL(url);
    const rest = `${parsed.pathname}${parsed.search}${parsed.hash}`.replace(/\/$/u, "");
    return `${parsed.host.replace(/^www\./iu, "")}${rest}`;
  } catch {
    return url;
  }
}

/** A link as its pill names it: the site and the last step of its path, `github.com/tiny-beads`. */
export function linkPillLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.host.replace(/^www\./iu, "");
    const last = parsed.pathname.split("/").filter(Boolean).at(-1);
    if (last === undefined) return host;
    let step = last;
    try { step = decodeURIComponent(last); } catch { /* a malformed escape stays as written */ }
    return `${host}/${step}`;
  } catch {
    return url;
  }
}

export function extractFirstHttpUrl(text: string): string | null {
  return httpUrlMatches(text)[0]?.url ?? null;
}

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    hellip: "…",
    laquo: "«",
    ldquo: "“",
    lt: "<",
    mdash: "\u2014",
    nbsp: " ",
    ndash: "–",
    quot: "\"",
    raquo: "»",
    rdquo: "”"
  };
  return value
    .replace(/&#x([0-9a-f]+);/giu, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/gu, (_, decimal: string) => String.fromCodePoint(Number.parseInt(decimal, 10)))
    .replace(/&([a-z]+);/giu, (whole, name: string) => named[name.toLowerCase()] ?? whole);
}

function plainText(value: string): string {
  return decodeHtmlEntities(value.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();
}

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(['"])(.*?)\\1`, "isu"));
  return match?.[2] === undefined ? undefined : decodeHtmlEntities(match[2].trim());
}

function cap(value: string | undefined, length: number): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  return value.slice(0, length);
}

export function parseLinkPreviewMetadata(html: string, finalUrl: string, options: { allowSvgIcons?: boolean } = {}): ParsedLinkPreviewMetadata | null {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(finalUrl);
  } catch {
    return null;
  }
  const linkTags = [...html.matchAll(/<link\b[^>]*>/giu)].map((match) => match[0]);
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1];
  const title = cap(titleTag === undefined ? undefined : plainText(titleTag), 200);
  const iconTags = linkTags.flatMap((tag, index) => {
    const rel = attribute(tag, "rel")?.toLowerCase().split(/\s+/u) ?? [];
    const priority = rel.includes("icon") ? 0 : rel.includes("apple-touch-icon") ? 2 : -1;
    const href = attribute(tag, "href");
    const type = attribute(tag, "type")?.toLowerCase().split(";")[0].trim();
    return priority >= 0 && href !== undefined ? [{ href, index, priority, type }] : [];
  });
  const seen = new Set<string>();
  const iconCandidates: string[] = [];
  for (const candidate of iconTags.sort((left, right) => left.priority - right.priority || left.index - right.index)) {
    try {
      const resolved = new URL(candidate.href, parsedUrl);
      if (resolved.protocol !== "http:" && resolved.protocol !== "https:") continue;
      const path = resolved.pathname.toLowerCase();
      if (!options.allowSvgIcons && (candidate.type?.startsWith("image/svg") === true || path.endsWith(".svg") || path.endsWith(".svgz"))) continue;
      const icon = cap(resolved.toString(), 2_000);
      if (icon !== undefined && !seen.has(icon)) {
        seen.add(icon);
        iconCandidates.push(icon);
      }
    } catch {
      continue;
    }
  }
  const fallback = new URL("/favicon.ico", parsedUrl).toString();
  const fallbackIndex = iconCandidates.indexOf(fallback);
  if (fallbackIndex >= 0) iconCandidates.splice(fallbackIndex, 1);
  iconCandidates.push(fallback);

  return {
    domain: parsedUrl.hostname,
    iconCandidates,
    ...(title === undefined ? {} : { title }),
    url: parsedUrl.toString()
  };
}
