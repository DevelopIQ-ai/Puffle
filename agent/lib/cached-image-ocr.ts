import { createHash } from "node:crypto";
import { getChatImageOcr, writeChatImageOcr, type ChatImageOcrKey } from "@puffle/memory";
import { recognizeImageText } from "./image-ocr.ts";
import { measureAttachmentStage } from "./file-upload-telemetry.ts";
import { SHOWN_IMAGE_BYTE_LIMIT } from "./show-image.ts";

// Bump when language data, recognition settings or text truncation changes.
const OCR_VERSION = "eng-tesseract7-v1";
const MAX_ACTIVE = 2;
const MAX_QUEUED = 16;
const OCR_BUDGET_MS = 15_000;

interface OcrDependencies {
  get(input: ChatImageOcrKey): Promise<{ text: string | null } | null>;
  write(input: ChatImageOcrKey & { text: string | null }): Promise<boolean>;
  recognize(bytes: Uint8Array, timeoutMs: number): Promise<string | null>;
  now?: () => number;
}

/** Scope and bytes must come from an already-authorized, integrity-checked attachment. */
export function createCachedImageRecognizer(dependencies: OcrDependencies) {
  const jobs = new Map<string, Promise<string | null>>();
  const queued: Array<() => void> = [];
  let active = 0;
  return async (input: { orgId: string; environment: string; bytes: Uint8Array; sessionId?: string }): Promise<string | null> => {
    const now = dependencies.now ?? (() => performance.now());
    const deadline = now() + OCR_BUDGET_MS;
    if (input.bytes.byteLength > SHOWN_IMAGE_BYTE_LIMIT) return null;
    const identity: ChatImageOcrKey = {
      orgId: input.orgId, environment: input.environment,
      digest: createHash("sha256").update(input.bytes).digest("hex"), version: OCR_VERSION
    };
    const cached = await dependencies.get(identity).catch(() => null);
    const timing = { orgId: input.orgId, sessionId: input.sessionId, stage: "ocr" as const, bytes: input.bytes.byteLength, cacheHit: cached !== null };
    if (cached !== null) return measureAttachmentStage(timing, async () => cached.text);
    const key = JSON.stringify(identity);
    let job = jobs.get(key);
    if (job === undefined) {
      if (jobs.size >= MAX_ACTIVE + MAX_QUEUED) throw new Error("image OCR busy");
      job = (async () => {
        await new Promise<void>((resolve, reject) => {
          if (active < MAX_ACTIVE) { active += 1; resolve(); }
          else {
            const grant = () => { clearTimeout(timer); active += 1; resolve(); };
            const timer = setTimeout(() => {
              const index = queued.indexOf(grant);
              if (index >= 0) queued.splice(index, 1);
              reject(new Error("image OCR timed out"));
            }, Math.max(1, deadline - now()));
            timer.unref?.();
            queued.push(grant);
          }
        });
        try {
          // Another instance may have filled the durable cache while this job waited.
          const ready = await dependencies.get(identity).catch(() => null);
          if (ready !== null) return ready.text;
          const remainingMs = Math.floor(deadline - now());
          if (remainingMs <= 0) throw new Error("image OCR timed out");
          const text = await dependencies.recognize(input.bytes, remainingMs);
          await dependencies.write({ ...identity, text }).catch(() => false);
          return text;
        } finally {
          active -= 1;
          const next = queued.shift();
          next?.();
        }
      })().finally(() => { jobs.delete(key); });
      jobs.set(key, job);
    }
    return measureAttachmentStage(timing, () => job!);
  };
}

export const recognizeCachedImageText = createCachedImageRecognizer({
  get: getChatImageOcr, write: writeChatImageOcr, recognize: (bytes, timeoutMs) => recognizeImageText(bytes, { timeoutMs })
});
