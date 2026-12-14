import { promisify } from "node:util";
import { constants, zstdCompress } from "node:zlib";

const compress = promisify(zstdCompress);
const MIN_BYTES = 16 * 1024;
const MAX_BYTES = 128 * 1024 * 1024;

/** Preserve the complete Responses input while sending fewer bytes to OpenAI. */
export function withOpenAIRequestCompression(send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.origin !== "https://api.openai.com" || url.pathname !== "/v1/responses"
      || init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") {
      return send(input, init);
    }
    const headers = new Headers(init.headers ?? (input instanceof Request ? input.headers : undefined));
    if (headers.get("content-type")?.split(";")[0]?.trim() !== "application/json"
      || (headers.has("content-encoding") && headers.get("content-encoding") !== "identity")) {
      return send(input, init);
    }
    const bytes = Buffer.from(init.body);
    if (bytes.length < MIN_BYTES || bytes.length > MAX_BYTES) return send(input, init);
    init.signal?.throwIfAborted();
    const compressed = await compress(bytes, { params: { [constants.ZSTD_c_compressionLevel]: 3 } });
    init.signal?.throwIfAborted();
    // OpenAI refuses decompression ratios above 100:1. Identity remains valid
    // for these highly repetitive inputs and for bodies that do not get smaller.
    if (compressed.length >= bytes.length || bytes.length > compressed.length * 100) return send(input, init);
    headers.set("content-encoding", "zstd");
    headers.delete("content-length");
    return send(input, { ...init, headers, body: new Uint8Array(compressed) });
  };
}
