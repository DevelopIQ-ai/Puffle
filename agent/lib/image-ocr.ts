import { createRequire } from "node:module";
import { createWorker } from "tesseract.js";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image";

const MAX_OCR_TEXT_CHARS = 12_000;
const OCR_TIMEOUT_MS = 15_000;
const require = createRequire(import.meta.url);
const { langPath } = require("@tesseract.js-data/eng") as { langPath: string };
const workerPath = require.resolve("tesseract.js/src/worker-script/node/index.js");

export interface ImageTextWord {
  start: number;
  end: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Reads English text from the same durable bytes supplied as visual input. */
export async function recognizeImageText(bytes: Uint8Array, options: { timeoutMs?: number; onWords?: (words: ImageTextWord[]) => void } = {}): Promise<string | null> {
  if (bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT) return null;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error("image OCR timed out")), Math.max(1, Math.min(options.timeoutMs ?? OCR_TIMEOUT_MS, OCR_TIMEOUT_MS)));
    timeout.unref?.();
  });
  // Tesseract already rejects the job promise; its default event handler also throws uncaught.
  const workerPromise = createWorker("eng", 1, { langPath, workerPath, gzip: true, cacheMethod: "none", errorHandler: () => {} });
  let worker: Awaited<typeof workerPromise> | undefined;
  try {
    worker = await Promise.race([workerPromise, timedOut]);
    const { data } = await Promise.race([worker.recognize(Buffer.from(bytes), {}, options.onWords ? { blocks: true } : undefined), timedOut]);
    const text = data.text.trim();
    if (options.onWords) {
      const words: ImageTextWord[] = [];
      const leading = data.text.length - data.text.trimStart().length;
      let cursor = 0;
      for (const block of data.blocks ?? []) for (const paragraph of block.paragraphs) for (const line of paragraph.lines) for (const word of line.words) {
        if (!word.text || words.length >= 8000) continue;
        const index = data.text.indexOf(word.text, cursor);
        if (index < 0) continue;
        cursor = index + word.text.length;
        const start = index - leading, end = cursor - leading;
        if (start >= 0 && end <= Math.min(text.length, MAX_OCR_TEXT_CHARS)) words.push({ start, end, ...word.bbox });
      }
      options.onWords(words);
    }
    return text.length === 0 ? null : text.slice(0, MAX_OCR_TEXT_CHARS);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    if (worker !== undefined) await worker.terminate();
    else void workerPromise.then((ready) => ready.terminate()).catch(() => {});
  }
}
