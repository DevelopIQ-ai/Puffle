/** Stops scheduling on failure, but settles active work before returning the error. */
export async function forEachConcurrent<T>(
  items: readonly T[], concurrency: number, work: (item: T, index: number) => Promise<void>
): Promise<void> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("invalid concurrency");
  let next = 0;
  let failed = false;
  let cause: unknown;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try { await work(items[index]!, index); }
      catch (error) {
        if (!failed) { failed = true; cause = error; }
      }
    }
  }));
  if (failed) throw cause;
}
