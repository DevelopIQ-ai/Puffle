const EXTENSIONS: Record<string, string> = {
  "image/avif": "avif",
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp"
};

const PROXY_PATH = "/api/link-preview/image";

/** The picture's own address, looking through Puffle's image proxy. */
function originalUrl(src: string): URL | null {
  try {
    const url = new URL(src, "http://localhost");
    const proxied = url.pathname === PROXY_PATH ? url.searchParams.get("url") : null;
    return proxied === null ? url : new URL(proxied);
  } catch {
    return null;
  }
}

/** A name to save a picture under: its own file name when it has one, else one from its type. */
export function imageFileName(src: string, mediaType: string): string {
  const url = originalUrl(src);
  if (url !== null && url.protocol !== "data:" && url.protocol !== "blob:") {
    const last = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    if (/^[^\\/:*?"<>|]+\.(avif|gif|jpe?g|png|svg|webp)$/i.test(last)) return last;
  }
  return `puffle-image.${EXTENSIONS[mediaType.split(";")[0]!.trim()] ?? "png"}`;
}

/** Where the bytes can be read from this page: remote pictures go through the proxy, which has no CORS to trip on. */
function fetchableUrl(src: string): string {
  if (src.startsWith("data:") || src.startsWith("blob:") || src.startsWith("/")) return src;
  const url = new URL(src, window.location.href);
  if (url.origin === window.location.origin || url.protocol !== "https:") return url.href;
  return `${PROXY_PATH}?url=${encodeURIComponent(url.href)}`;
}

/** Saves a picture to the person's downloads, or opens it in a tab when its bytes cannot be read. */
export async function downloadImage(src: string): Promise<void> {
  try {
    const response = await fetch(fetchableUrl(src));
    if (!response.ok) throw new Error(`image fetch failed: ${response.status}`);
    const blob = await response.blob();
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.download = imageFileName(src, blob.type);
    link.href = href;
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  } catch {
    window.open(src, "_blank", "noopener,noreferrer");
  }
}
