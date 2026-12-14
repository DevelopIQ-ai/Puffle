// Remembered so a chat can reserve an image's box before the image loads,
// instead of growing by its height a moment after the chat appears.
const STORAGE_KEY = "puffle:image-sizes:v1";
const LIMIT = 500;

export interface ImageSize {
  width: number;
  height: number;
}

let sizes: Map<string, ImageSize> | null = null;

function load(): Map<string, ImageSize> {
  if (sizes !== null) return sizes;
  sizes = new Map();
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(parsed)) for (const entry of parsed) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && validSize(entry[1], entry[2])) {
        sizes.set(entry[0], { width: entry[1], height: entry[2] });
      }
    }
  } catch {
    // A reserved box is a convenience, so unavailable or malformed storage is harmless.
  }
  return sizes;
}

function validSize(width: unknown, height: unknown): width is number {
  return typeof width === "number" && typeof height === "number"
    && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0;
}

/** The stable name for an image's size: its stored URL, or the media key for inline data. */
export function imageSizeKey(mediaKey: string, url: string): string {
  const stored = url.replace(/[?&]imageRetry=\d+$/u, "");
  return stored.startsWith("data:") ? `${mediaKey}:${stored.length}` : stored;
}

export function rememberedImageSize(key: string): ImageSize | undefined {
  if (typeof window === "undefined") return undefined;
  return load().get(key);
}

export function rememberImageSize(key: string, width: number, height: number): void {
  if (typeof window === "undefined" || !validSize(width, height)) return;
  const known = load();
  const current = known.get(key);
  if (current?.width === width && current.height === height) return;
  known.delete(key);
  known.set(key, { width, height });
  while (known.size > LIMIT) known.delete(known.keys().next().value!);
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...known].map(([name, size]) => [name, size.width, size.height])));
  } catch {
    // A reserved box is a convenience, so unavailable storage is harmless.
  }
}

/**
 * The box a thumbnail capped at `maxHeight` and its container's width takes,
 * so the image keeps its shape when either cap applies.
 */
export function reservedImageStyle(size: ImageSize, maxHeight: number): { aspectRatio: string; width: string } {
  return {
    aspectRatio: `${size.width} / ${size.height}`,
    width: `${Math.min(size.width, maxHeight * size.width / size.height)}px`
  };
}
