/**
 * A coarse event loop stall record for latency attribution. A timer that
 * should fire every SAMPLE_MS records how late it ran; a turn's setup window
 * reads the worst stall inside it, which tells a slow database apart from a
 * runtime too busy to read the database's answers. Per process and unscoped,
 * like the query record: a window can include a neighbour turn's stall.
 */
const SAMPLE_MS = 20;
const CAPACITY = 3_000;
const samples: Array<{ at: number; lagMs: number }> = [];
let timer: ReturnType<typeof setInterval> | undefined;

export function startEventLoopLagSampler(): void {
  if (timer !== undefined) return;
  let expected = Date.now() + SAMPLE_MS;
  timer = setInterval(() => {
    const now = Date.now();
    const lagMs = Math.max(0, now - expected);
    expected = now + SAMPLE_MS;
    if (lagMs === 0) return;
    if (samples.length >= CAPACITY) samples.splice(0, samples.length - CAPACITY + 1);
    samples.push({ at: now, lagMs });
  }, SAMPLE_MS);
  timer.unref?.();
}

/** The longest stall that ended in [from, to]; 0 when none was recorded. */
export function maxEventLoopLag(from: number, to: number): number {
  startEventLoopLagSampler();
  let max = 0;
  for (const sample of samples) {
    if (sample.at >= from && sample.at <= to) max = Math.max(max, sample.lagMs);
  }
  return max;
}

/** Test seam. */
export function recordEventLoopLag(at: number, lagMs: number): void {
  samples.push({ at, lagMs });
}
