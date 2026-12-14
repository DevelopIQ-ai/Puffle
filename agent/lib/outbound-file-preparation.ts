const PREPARATION_LIMIT = 3;
let active = 0;
const waiting: Array<() => void> = [];

async function preparationSlot<T>(work: () => Promise<T>): Promise<T> {
  if (active === PREPARATION_LIMIT) await new Promise<void>(resolve => waiting.push(resolve));
  else active += 1;
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

/** One process-wide bound for downloads and whole grant/upload chains, including
 * concurrent destination deliveries. Awaiting the permit keeps the caller's
 * async tenant context. Join active siblings before releasing receipt ownership
 * on failure; queued siblings from that batch do no further preparation. */
export async function prepareOutboundFiles<T, R>(
  files: readonly T[],
  prepare: (file: T) => Promise<R>
): Promise<R[]> {
  let failed = false;
  const results = await Promise.allSettled(files.map(file => preparationSlot(async () => {
    if (failed) return;
    try {
      return await prepare(file);
    } catch (cause) {
      failed = true;
      throw cause;
    }
  })));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
  return results.map(result => (result as PromiseFulfilledResult<R>).value);
}
