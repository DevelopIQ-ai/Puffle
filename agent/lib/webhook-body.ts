export async function readWebhookBody(request: Request, maxBytes: number) {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) return { ok: false as const, code: "body_too_large" as const };
  const reader = request.body?.getReader();
  if (!reader) return { ok: true as const, rawBody: Buffer.alloc(0) };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return { ok: false as const, code: "body_too_large" as const };
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true as const, rawBody: Buffer.concat(chunks.map(Buffer.from)) };
}
