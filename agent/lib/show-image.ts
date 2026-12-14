/**
 * Reading an image out of the sandbox so the chat can hold it.
 *
 * The sandbox is per session and the model can wipe it, so a path is not a way
 * to show anyone anything. The bytes have to move into the turn's own result,
 * which is durable, and that is all this does: read, check it is an image small
 * enough to carry, and hand back base64.
 *
 * The check is on the bytes, not the name. A name says what the model meant to
 * write, and a half-written png is exactly what a crashed plotting script
 * leaves behind: trusting the extension is how the chat ends up drawing a
 * broken image under a reply saying the chart is up.
 */

import { deflateSync, inflateSync } from "node:zlib";
import { createHash } from "node:crypto";

/** Image types a browser draws from a `data:` url, by extension. */
const TYPE_BY_EXTENSION = new Map<string, string>([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["jpeg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"]
]);

/** What can be shown, for the tool description and the model's error. */
export const SHOWABLE_IMAGE_TYPES = ["png", "jpg", "jpeg", "gif", "webp"] as const;

/**
 * The largest image the chat carries. The bytes end up in conversation history
 * and in every later checkpoint of the session, so a screenshot-sized picture is
 * fine and a poster is not.
 */
export const SHOWN_IMAGE_BYTE_LIMIT = 5 * 1024 * 1024;

/** An image in a form the transcript can draw. */
export interface ShownImage {
  readonly path: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly imageBase64: string;
}

/** Read succeeded, or it did not and the model is told why in a sentence. */
export type ShowImageResult = ({ readonly ok: true } & ShownImage) | { readonly ok: false; readonly reason: string };

/** The one sandbox capability this needs, so a test does not need a sandbox. */
export interface ImageReader {
  readBinaryFile(options: { path: string }): PromiseLike<Uint8Array | null>;
  resolvePath?(path: string): string;
}

/** The last path segment, which is what the chat labels the image with. */
function filenameOf(path: string): string {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments.at(-1) ?? path;
}

function mediaTypeOf(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return undefined;
  return TYPE_BY_EXTENSION.get(filename.slice(dot + 1).toLowerCase());
}

function starts(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  return signature.every((byte, index) => bytes[at + index] === byte);
}

function ends(bytes: Uint8Array, signature: readonly number[]): boolean {
  return starts(bytes, signature, bytes.byteLength - signature.length);
}

/**
 * The png colour types, each with its samples per pixel and the bit depths the
 * format allows it: truecolor at one bit a sample is not an image, it is a header
 * a decoder rejects, and the row geometry derived from it would be arithmetic
 * about nothing.
 */
const PNG_COLOURS = new Map<number, { readonly channels: number; readonly depths: readonly number[] }>([
  [0, { channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { channels: 3, depths: [8, 16] }],
  [3, { channels: 1, depths: [1, 2, 4, 8] }],
  [4, { channels: 2, depths: [8, 16] }],
  [6, { channels: 4, depths: [8, 16] }]
]);

/** Adam7: the offset and step of each interlace pass, in x and y. */
const PNG_PASSES: readonly (readonly [number, number, number, number])[] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2]
];

interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly channels: number;
  readonly interlaced: boolean;
}

/** The size and shape of every row the header describes, pass by pass. */
function pngRows(header: PngHeader): readonly { readonly bytes: number; readonly count: number }[] {
  const rows = (width: number, height: number): { bytes: number; count: number } => ({
    bytes: Math.ceil((width * header.channels * header.depth) / 8),
    count: width === 0 || height === 0 ? 0 : height
  });
  if (!header.interlaced) return [rows(header.width, header.height)];
  return PNG_PASSES.map(([x, y, xStep, yStep]) =>
    rows(Math.ceil((header.width - x) / xStep), Math.ceil((header.height - y) / yStep))
  );
}

/**
 * Whether the inflated pixel data is the rows the header promised: every row is
 * a filter byte in 0 to 4 followed by its own width in bytes, and they end
 * together with the stream. A count that matches while a filter byte does not is
 * still bytes no decoder will draw.
 */
function pngRowsHold(inflated: Uint8Array, header: PngHeader): boolean {
  let at = 0;
  for (const row of pngRows(header)) {
    for (let drawn = 0; drawn < row.count; drawn += 1) {
      if (at + row.bytes + 1 > inflated.byteLength) return false;
      if ((inflated[at] ?? 0) > 4) return false;
      at += row.bytes + 1;
    }
  }
  return at === inflated.byteLength;
}

/**
 * Whether a png holds a whole picture: its chunks tile the file, and its pixel
 * data inflates to exactly the size its own header describes.
 *
 * Png is a list of length-prefixed chunks wrapping one deflate stream, so both
 * halves of that are checkable here with no decoder: a file cut short does not
 * land on its own last byte, and pixel data that is corrupt or missing rows does
 * not inflate to width by height. That is the difference between a chart and
 * what a plotting script killed halfway leaves behind.
 */
function wholePng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pixels: Uint8Array[] = [];
  let header: PngHeader | undefined;
  let at = 8;
  for (;;) {
    if (at + 12 > bytes.byteLength) return false;
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (header === undefined && type !== "IHDR") return false;
    if (type === "IHDR") {
      if (length !== 13) return false;
      const colour = PNG_COLOURS.get(data[9] ?? -1);
      const depth = data[8] ?? 0;
      const width = view.getUint32(at + 8);
      const height = view.getUint32(at + 12);
      // Compression and filter method each have one defined value, and interlacing is on or off.
      if (colour === undefined || !colour.depths.includes(depth)) return false;
      if (width === 0 || height === 0 || data[10] !== 0 || data[11] !== 0 || (data[12] ?? 2) > 1) return false;
      header = { width, height, depth, channels: colour.channels, interlaced: data[12] === 1 };
    }
    if (type === "IDAT") pixels.push(data);
    at += 12 + length;
    if (type === "IEND") break;
    if (at > bytes.byteLength) return false;
  }
  if (at !== bytes.byteLength || header === undefined || pixels.length === 0) return false;
  try {
    return pngRowsHold(inflateSync(Buffer.concat(pixels)), header);
  } catch {
    return false;
  }
}

/**
 * The type the bytes actually are, and whether they are all there.
 *
 * Png is checked all the way down, because it is what a plotting library writes
 * by default. The others end in a marker, so what is checked there is that the
 * ending is present: a script killed halfway writes a real header over an image
 * no browser will draw.
 */
function decodedType(bytes: Uint8Array): { readonly mediaType: string; readonly complete: boolean } | undefined {
  if (starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return { mediaType: "image/png", complete: wholePng(bytes) };
  }
  if (starts(bytes, [0xff, 0xd8, 0xff])) {
    return { mediaType: "image/jpeg", complete: ends(bytes, [0xff, 0xd9]) };
  }
  if (starts(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return { mediaType: "image/gif", complete: ends(bytes, [0x3b]) };
  }
  if (starts(bytes, [0x52, 0x49, 0x46, 0x46]) && starts(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    const declared = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    return { mediaType: "image/webp", complete: bytes.byteLength >= declared + 8 };
  }
  return undefined;
}

const BROWSER_EVIDENCE_LIMIT = 3 * 1024 * 1024;
const BROWSER_EVIDENCE_MAX_PIXELS = 16_777_216;

export interface SanitizedBrowserEvidence {
  readonly mediaType: "image/png" | "image/jpeg";
  readonly bytes: number;
  readonly imageBase64: string;
  readonly digest: string;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) === 0 ? 0 : 0xedb88320);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const result = Buffer.alloc(12 + data.byteLength);
  result.writeUInt32BE(data.byteLength, 0);
  typeBytes.copy(result, 4);
  Buffer.from(data).copy(result, 8);
  result.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 8 + data.byteLength);
  return result;
}

function sanitizePng(bytes: Uint8Array): Buffer | undefined {
  if (!starts(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idat: Uint8Array[] = [];
  let ihdr: Uint8Array | undefined;
  let palette: Uint8Array | undefined;
  let at = 8;
  while (at < bytes.byteLength) {
    if (at + 12 > bytes.byteLength) return undefined;
    const length = view.getUint32(at);
    if (length > bytes.byteLength - at - 12) return undefined;
    const typeBytes = bytes.subarray(at + 4, at + 8);
    const type = String.fromCharCode(...typeBytes);
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (view.getUint32(at + 8 + length) !== crc32(Buffer.concat([Buffer.from(typeBytes), Buffer.from(data)]))) return undefined;
    if (type === "IHDR") {
      if (ihdr !== undefined || length !== 13) return undefined;
      ihdr = Uint8Array.from(data);
      const width = view.getUint32(at + 8);
      const height = view.getUint32(at + 12);
      if (width === 0 || height === 0 || width > BROWSER_EVIDENCE_MAX_PIXELS || height > BROWSER_EVIDENCE_MAX_PIXELS || width * height > BROWSER_EVIDENCE_MAX_PIXELS) return undefined;
    } else if (type === "PLTE") palette = Uint8Array.from(data);
    else if (type === "IDAT") idat.push(Uint8Array.from(data));
    else if (type === "IEND") {
      at += 12 + length;
      if (length !== 0 || at !== bytes.byteLength || ihdr === undefined || idat.length === 0 || !wholePng(bytes)) return undefined;
      const inflated = inflateSync(Buffer.concat(idat));
      return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk("IHDR", ihdr),
        ...(palette === undefined ? [] : [pngChunk("PLTE", palette)]),
        pngChunk("IDAT", deflateSync(inflated)),
        pngChunk("IEND", new Uint8Array())
      ]);
    }
    at += 12 + length;
  }
  return undefined;
}

function sanitizeJpeg(bytes: Uint8Array): Buffer | undefined {
  if (!starts(bytes, [0xff, 0xd8, 0xff])) return undefined;
  const kept: Buffer[] = [Buffer.from([0xff, 0xd8])];
  let at = 2;
  let dimensions = false;
  let scan = false;
  while (at < bytes.byteLength) {
    if (bytes[at] !== 0xff) return undefined;
    while (bytes[at] === 0xff) at += 1;
    const marker = bytes[at++];
    if (marker === undefined || marker === 0x00) return undefined;
    if (marker === 0xd9) {
      if (at !== bytes.byteLength || !dimensions || !scan) return undefined;
      kept.push(Buffer.from([0xff, 0xd9]));
      return Buffer.concat(kept);
    }
    if (marker === 0xda) {
      if (at + 2 > bytes.byteLength) return undefined;
      const length = (bytes[at]! << 8) | bytes[at + 1]!;
      if (length < 2 || at + length > bytes.byteLength) return undefined;
      const start = at - 2;
      at += length;
      while (at < bytes.byteLength) {
        if (bytes[at] !== 0xff) { at += 1; continue; }
        const next = bytes[at + 1];
        if (next === 0x00 || (next !== undefined && next >= 0xd0 && next <= 0xd7)) { at += 2; continue; }
        break;
      }
      kept.push(Buffer.from(bytes.subarray(start, at)));
      scan = true;
      continue;
    }
    if (marker >= 0xd0 && marker <= 0xd7) return undefined;
    if (at + 2 > bytes.byteLength) return undefined;
    const length = (bytes[at]! << 8) | bytes[at + 1]!;
    if (length < 2 || at + length > bytes.byteLength) return undefined;
    const start = at - 2;
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 8) return undefined;
      const height = (bytes[at + 3]! << 8) | bytes[at + 4]!;
      const width = (bytes[at + 5]! << 8) | bytes[at + 6]!;
      if (width === 0 || height === 0 || width * height > BROWSER_EVIDENCE_MAX_PIXELS) return undefined;
      dimensions = true;
    }
    if (!((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe)) kept.push(Buffer.from(bytes.subarray(start, at + length)));
    at += length;
  }
  return undefined;
}

/** Validates and metadata-strips the one fixed browser evidence slot. */
export function sanitizeBrowserEvidence(bytes: Uint8Array, expectedDigest: string): SanitizedBrowserEvidence | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > BROWSER_EVIDENCE_LIMIT || !/^sha256:[a-f0-9]{64}$/u.test(expectedDigest)) return undefined;
  const actual = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (actual !== expectedDigest) return undefined;
  const png = sanitizePng(bytes);
  const jpeg = png === undefined ? sanitizeJpeg(bytes) : undefined;
  const clean = png ?? jpeg;
  if (clean === undefined || clean.byteLength > BROWSER_EVIDENCE_LIMIT) return undefined;
  const mediaType = png === undefined ? "image/jpeg" : "image/png";
  return { mediaType, bytes: clean.byteLength, imageBase64: clean.toString("base64"), digest: `sha256:${createHash("sha256").update(clean).digest("hex")}` };
}

/**
 * Reads one image from the sandbox as base64.
 *
 * A missing file, a file that is not an image, and a file too big to carry are
 * all the outside world being how it is rather than a bug, so each comes back as
 * a refusal the model can act on: the alternative is a thrown error that costs
 * the turn, and a turn that dies here is a turn that already drew the chart.
 */
export async function readShowableImage(sandbox: ImageReader, path: string): Promise<ShowImageResult> {
  const filename = filenameOf(path);
  const mediaType = mediaTypeOf(filename);
  if (mediaType === undefined) {
    return {
      ok: false,
      reason:
        `${filename} is not a type the chat can draw. Showable types are ` +
        `${SHOWABLE_IMAGE_TYPES.join(", ")}, so save the image as one of those and call this again.`
    };
  }
  const absolute = sandbox.resolvePath?.(path) ?? path;
  const bytes = await sandbox.readBinaryFile({ path: absolute });
  if (bytes === null) {
    return { ok: false, reason: `there is no file at ${absolute} in your sandbox, so nothing was shown` };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, reason: `${absolute} is empty, so nothing was shown: check whatever wrote it actually ran` };
  }
  if (bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT) {
    return {
      ok: false,
      reason:
        `${filename} is ${String(bytes.byteLength)} bytes, over the ${String(SHOWN_IMAGE_BYTE_LIMIT)} byte limit ` +
        `the chat can carry. Write a smaller one, by lowering the resolution or saving as jpeg, and call this again.`
    };
  }
  const decoded = decodedType(bytes);
  if (decoded === undefined) {
    return {
      ok: false,
      reason:
        `${filename} is named like an image but its bytes are not one of ${SHOWABLE_IMAGE_TYPES.join(", ")}, so ` +
        `nothing was shown. Check what wrote it: a script that failed often leaves its error in the file instead.`
    };
  }
  if (!decoded.complete) {
    return {
      ok: false,
      reason:
        `${filename} is a damaged ${decoded.mediaType}: it stops before its end or its pixel data does not hold ` +
        `together, so it would draw as a broken image and nothing was shown. Whatever wrote it did not finish; ` +
        `write it again and call this after it exits.`
    };
  }
  return {
    ok: true,
    path: absolute,
    filename,
    mediaType: decoded.mediaType,
    bytes: bytes.byteLength,
    imageBase64: Buffer.from(bytes).toString("base64")
  };
}
