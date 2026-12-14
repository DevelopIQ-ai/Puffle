/**
 * Fitting an attached image into what the model can actually look at.
 *
 * eve stages an attachment into the sandbox and inlines its bytes into the
 * model's message only while an image is at most 3 MiB, handing the model a
 * file path instead above that. A phone photo or a retina screenshot is
 * routinely larger than that, and refusing it is the wrong answer: the pixels
 * that carry the meaning survive a downscale, so the image is re-encoded until
 * it fits rather than turned away.
 */

/** eve's own threshold for inlining an image's bytes into the model message. */
export const MAX_MODEL_IMAGE_BYTES = 3 * 1024 * 1024;

/** The largest attachment the browser will accept before giving up. */
export const MAX_SOURCE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/**
 * Long-edge caps and jpeg qualities to try in order. The first cap is already
 * more detail than any current model reads, so the later ones only come into
 * play for images that stay large even then.
 */
const EDGE_CAPS = [2000, 1400, 1000, 700] as const;
const QUALITIES = [0.82, 0.6] as const;

/** Scales `width`x`height` down so neither edge is over `maxEdge`, keeping aspect. */
export function scaleToFit(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { height, width };
  const factor = maxEdge / longest;
  return {
    height: Math.max(1, Math.round(height * factor)),
    width: Math.max(1, Math.round(width * factor))
  };
}

/**
 * Replaces every image the model could not be shown with a re-encoded copy
 * that fits, and drops an oversized image that could not be re-encoded at all,
 * since attaching it would hand the model a file it cannot look at. Anything
 * already small enough, or not an image, is passed through untouched.
 */
export async function fitImagesForModel(files: readonly File[]): Promise<File[]> {
  const fitted = await Promise.all(
    files.map(async (file) => {
      if (!file.type.startsWith("image/")) return file;
      if (file.size <= MAX_MODEL_IMAGE_BYTES) return file;
      // Left for the caller's own size validation to refuse.
      if (file.size > MAX_SOURCE_ATTACHMENT_BYTES) return file;
      return await shrinkToFit(file);
    })
  );
  return fitted.filter((file): file is File => file !== null);
}

async function shrinkToFit(file: File): Promise<File | null> {
  const bitmap = await decode(file);
  if (bitmap === null) return null;

  try {
    for (const edge of EDGE_CAPS) {
      for (const quality of QUALITIES) {
        // A tainted or oversized canvas throws rather than returning nothing,
        // and that reads the same here as an encode that did not fit.
        const blob = await encodeJpeg(bitmap, edge, quality).catch(() => null);
        if (blob !== null && blob.size <= MAX_MODEL_IMAGE_BYTES) {
          return new File([blob], jpegName(file.name), {
            lastModified: file.lastModified,
            type: "image/jpeg"
          });
        }
      }
    }
    return null;
  } finally {
    bitmap.close();
  }
}

async function decode(file: File): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    // Explicit orientation: an engine defaulting to "none" would strip a phone
    // photo's exif rotation, and the jpeg written below carries no exif to
    // restore it from.
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // A format this browser cannot decode, such as heic outside safari.
    return null;
  }
}

async function encodeJpeg(bitmap: ImageBitmap, maxEdge: number, quality: number): Promise<Blob | null> {
  const size = scaleToFit(bitmap.width, bitmap.height, maxEdge);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (context === null) return null;
  // Photographs and screenshots both read better filled than keyed out, and
  // jpeg has no alpha to carry a transparent background anyway.
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, size.width, size.height);
  context.drawImage(bitmap, 0, 0, size.width, size.height);

  // canvas.toBlob is callback-based, so a promise wrapper is the only way.
  // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
  return new Promise((resolve) => {
    canvas.toBlob(resolve, "image/jpeg", quality);
  });
}

function jpegName(name: string): string {
  const base = name.replace(/\.[^.]+$/, "");
  return `${base.length === 0 ? "image" : base}.jpg`;
}
