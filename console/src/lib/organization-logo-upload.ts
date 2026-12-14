import { scaleToFit } from "./image-fit";

/** Longest edge of an uploaded logo. The mark never shows larger than this. */
const LOGO_EDGE = 512;

/** What the browser accepts in the file picker. */
export const LOGO_ACCEPT = "image/png,image/jpeg,image/webp";

/** The largest file the picker takes before shrinking it. */
const MAX_LOGO_SOURCE_BYTES = 10 * 1024 * 1024;

export class LogoUploadError extends Error {}

/**
 * Shrinks a picked logo to at most LOGO_EDGE pixels on its long edge and
 * re-encodes it as PNG, so transparency survives, then returns its bytes as
 * base64 for the upload request.
 */
export async function prepareLogoUpload(file: File): Promise<string> {
  if (!LOGO_ACCEPT.split(",").includes(file.type)) {
    throw new LogoUploadError("Choose a PNG, JPEG or WebP image.");
  }
  if (file.size > MAX_LOGO_SOURCE_BYTES) {
    throw new LogoUploadError("Choose an image under 10 MB.");
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new LogoUploadError("That image could not be read.");
  }
  const size = scaleToFit(bitmap.width, bitmap.height, LOGO_EDGE);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext("2d");
  if (context === null) {
    bitmap.close();
    throw new LogoUploadError("That image could not be read.");
  }
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (blob === null) throw new LogoUploadError("That image could not be read.");
  return base64(new Uint8Array(await blob.arrayBuffer()));
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}
