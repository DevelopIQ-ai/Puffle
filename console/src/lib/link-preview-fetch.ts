import type { LinkPreviewMetadata } from "@/lib/link-preview";
import { parseLinkPreviewMetadata } from "@/lib/link-preview";
import { assertPublicUrl, createPublicLookup, validatePublicUrl } from "@/lib/link-preview-ssrf";
import { Agent, fetch as undiciFetch, type Response } from "undici";

const MAX_HTML_BYTES = 512 * 1024;
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_ICON_PROBES = 4;
const RASTER_IMAGE_TYPES = new Set([
  "image/avif",
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/x-icon"
]);
const cache = new Map<string, { expiresAt: number; preview: LinkPreviewMetadata | null }>();
const positiveTtl = 3 * 60 * 60 * 1000;
const negativeTtl = 10 * 60 * 1000;
const publicAgent = new Agent({
  connect: { lookup: createPublicLookup() } as NonNullable<Agent.Options["connect"]>
});

function cacheSet(url: string, preview: LinkPreviewMetadata | null): void {
  cache.delete(url);
  cache.set(url, { expiresAt: Date.now() + (preview === null ? negativeTtl : positiveTtl), preview });
  while (cache.size > 200) cache.delete(cache.keys().next().value as string);
}

async function publicFetch(url: string, accept = "text/html"): Promise<{ response: Response; finalUrl: string }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const validated = await assertPublicUrl(current);
    const response = await undiciFetch(validated, {
      dispatcher: publicAgent,
      headers: {
        accept,
        "user-agent": "Puffle link preview/1.0"
      },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null || hop === MAX_REDIRECTS) throw new Error("too many redirects");
      current = new URL(location, validated).toString();
      continue;
    }
    return { finalUrl: validated.toString(), response };
  }
  throw new Error("too many redirects");
}

async function readAtMost(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (size + next.value.byteLength > maxBytes) {
        chunks.push(next.value.subarray(0, maxBytes - size));
        size = maxBytes;
        await reader.cancel();
        break;
      }
      size += next.value.byteLength;
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function resolveIcon(candidates: readonly string[]): Promise<string | undefined> {
  const toProbe = candidates.length > MAX_ICON_PROBES
    ? [...candidates.slice(0, MAX_ICON_PROBES - 1), candidates.at(-1)!]
    : candidates;
  for (const candidate of toProbe) {
    try {
      const { response, finalUrl } = await fetchPublicImage(candidate, { allowSvg: true });
      if (response.body === null) continue;
      await response.body.cancel();
      return finalUrl;
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function fetchLinkPreview(url: string): Promise<LinkPreviewMetadata | null> {
  const validatedUrl = validatePublicUrl(url);
  if (validatedUrl === null) return null;
  const cacheKey = validatedUrl.toString();
  const cached = cache.get(cacheKey);
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.preview;
  if (cached !== undefined) cache.delete(cacheKey);

  try {
    const { finalUrl, response } = await publicFetch(cacheKey);
    const resolvedCached = cache.get(finalUrl);
    if (resolvedCached !== undefined && resolvedCached.expiresAt > Date.now()) {
      await response.body?.cancel();
      return resolvedCached.preview;
    }
    if (resolvedCached !== undefined) cache.delete(finalUrl);
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (
      response.status < 200 ||
      response.status >= 300 ||
      (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml"))
    ) {
      cacheSet(finalUrl, null);
      return null;
    }
    const parsed = parseLinkPreviewMetadata(await readAtMost(response, MAX_HTML_BYTES), finalUrl, { allowSvgIcons: true });
    if (parsed === null) {
      cacheSet(finalUrl, null);
      return null;
    }
    const { iconCandidates, ...metadata } = parsed;
    const icon = await resolveIcon(iconCandidates);
    const preview = icon === undefined
      ? metadata
      : { ...metadata, icon: `/api/link-preview/image?url=${encodeURIComponent(icon)}&icon=1` };
    cacheSet(finalUrl, preview);
    return preview;
  } catch {
    cacheSet(cacheKey, null);
    return null;
  }
}

export async function fetchPublicImage(url: string, options: { allowSvg?: boolean } = {}): Promise<{ response: Response; finalUrl: string }> {
  const result = await publicFetch(url, "image/*");
  if (result.response.status < 200 || result.response.status >= 300) {
    await result.response.body?.cancel();
    throw new Error("link preview image request failed");
  }
  const contentType = result.response.headers.get("content-type")?.toLowerCase().split(";")[0].trim() ?? "";
  if (!isAllowedPreviewImageType(contentType, options)) {
    await result.response.body?.cancel();
    throw new Error("link preview image is not a supported image");
  }
  return result;
}

export function isAllowedPreviewImageType(contentType: string, options: { allowSvg?: boolean } = {}): boolean {
  const type = contentType.toLowerCase().split(";")[0].trim();
  return RASTER_IMAGE_TYPES.has(type) || (options.allowSvg === true && type === "image/svg+xml");
}

export function limitedStream(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let size = 0;
  return new ReadableStream({
    async cancel(reason) {
      await reader.cancel(reason);
    },
    async pull(controller) {
      const next = await reader.read();
      if (next.done) {
        controller.close();
        reader.releaseLock();
        return;
      }
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        controller.error(new Error("link preview image is too large"));
        return;
      }
      controller.enqueue(next.value);
    }
  });
}
