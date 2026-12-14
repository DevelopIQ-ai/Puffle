/**
 * A short in-process record of every statement the two pools ran: when it
 * started, how long it took, and whether the pool had to open a connection
 * for it. A caller that knows a time window (a turn's setup, a request's
 * auth) sums the statements inside it to learn where that window went. The
 * record is per process and unscoped: on an instance serving several turns
 * at once a window can include a neighbour's statements, so the numbers are
 * an attribution aid, not a ledger.
 */

export type QueryStore = "tenant" | "control";

export interface QueryTiming {
  readonly store: QueryStore;
  /** The verb and first table of the statement, enough to tell them apart. */
  readonly label: string;
  /** Wall clock, ms since epoch, when the statement was issued. */
  readonly at: number;
  readonly ms: number;
  /** True when no idle connection was available and the pool opened one. */
  readonly openedConnection: boolean;
  /** True when the pool was already at its limit, so the statement waited for another to finish. */
  readonly queuedForConnection?: boolean;
}

export interface QueryLabelSummary {
  readonly label: string;
  readonly count: number;
  readonly ms: number;
}

export interface QueryWindowSummary {
  readonly count: number;
  /** Sum of statement durations; concurrent statements overlap, so this can exceed the window. */
  readonly ms: number;
  readonly openedConnections: number;
  /** Statements that waited for a connection because the pool was full. */
  readonly queuedConnections?: number;
  /** Wall time at least one statement was in flight: the window's database time without the overlap. */
  readonly wallMs?: number;
  /** The single slowest statement. */
  readonly maxMs?: number;
  /** The longest event loop stall the runtime's sampler saw in the window, when it runs one. */
  readonly loopLagMaxMs?: number;
  /** The labels that cost the most, by summed duration. */
  readonly slowest: readonly QueryLabelSummary[];
  /** The labels issued most often, by count: where a window's statement count went. */
  readonly frequent?: readonly QueryLabelSummary[];
}

const CAPACITY = 4_096;
const timings: QueryTiming[] = [];

/** Reduces a statement to `verb table`, so the same statement with different parameters shares a label. */
export function queryLabel(sql: string): string {
  const text = sql.replace(/\s+/g, " ").trim();
  const verb = /^(with|select|insert|update|delete)\b/i.exec(text)?.[1]?.toLowerCase() ?? text.slice(0, 12).toLowerCase();
  const table = /\b(?:from|into|update|join)\s+("?[a-z_][a-z0-9_.]*"?)/i.exec(text)?.[1]?.replace(/"/g, "");
  return table === undefined ? verb : `${verb} ${table}`;
}

export function recordQuery(timing: QueryTiming): void {
  if (timings.length >= CAPACITY) timings.splice(0, timings.length - CAPACITY + 1);
  timings.push(timing);
}

/** Sums the statements issued in [from, to], optionally for one store only. */
export function summarizeQueries(from: number, to: number, store?: QueryStore, top = 5, frequentTop = 20): QueryWindowSummary {
  const byLabel = new Map<string, { count: number; ms: number }>();
  let count = 0;
  let ms = 0;
  let openedConnections = 0;
  let queuedConnections = 0;
  let maxMs = 0;
  const spans: Array<readonly [number, number]> = [];
  for (const timing of timings) {
    if (timing.at < from || timing.at > to) continue;
    if (store !== undefined && timing.store !== store) continue;
    count += 1;
    ms += timing.ms;
    if (timing.openedConnection) openedConnections += 1;
    if (timing.queuedForConnection) queuedConnections += 1;
    maxMs = Math.max(maxMs, timing.ms);
    spans.push([timing.at, Math.min(to, timing.at + timing.ms)]);
    const key = `${timing.store}:${timing.label}`;
    const entry = byLabel.get(key) ?? { count: 0, ms: 0 };
    entry.count += 1;
    entry.ms += timing.ms;
    byLabel.set(key, entry);
  }
  const labels = [...byLabel.entries()]
    .map(([label, entry]) => ({ label, count: entry.count, ms: Math.round(entry.ms) }));
  const slowest = [...labels].sort((a, b) => b.ms - a.ms).slice(0, top);
  const frequent = labels.sort((a, b) => b.count - a.count || b.ms - a.ms).slice(0, frequentTop);
  return { count, ms: Math.round(ms), openedConnections, queuedConnections, wallMs: Math.round(coveredMs(spans)), maxMs: Math.round(maxMs), slowest, frequent };
}

function coveredMs(spans: Array<readonly [number, number]>): number {
  let covered = 0;
  let end = -Infinity;
  for (const [start, stop] of spans.sort((a, b) => a[0] - b[0])) {
    if (stop <= end) continue;
    covered += stop - Math.max(start, end);
    end = stop;
  }
  return covered;
}

/** Test seam. */
export function clearQueryTimings(): void {
  timings.length = 0;
}
