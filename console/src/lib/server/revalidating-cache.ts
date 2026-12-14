import { after } from "next/server";

/**
 * A per-process cache for reads from a slow upstream, such as Clerk or a
 * model provider's API, that most requests can answer from a recent copy.
 *
 * - Within `freshMs` a held answer is returned as is.
 * - Up to `staleMs` it is returned at once and read again behind the response,
 *   so the next request sees the newer answer without waiting for it.
 * - Past `staleMs`, or with nothing held, the caller waits for a read.
 * - A `fresh` read always loads, never joins an older read, and its answer
 *   replaces the held one for every later caller. Use it wherever a stale
 *   answer could grant something it should not.
 * - Callers that miss together share one load, and only the newest load may
 *   store its answer, so a slow older read never overwrites a newer one.
 * - `invalidate` drops the held answer and fences reads already in flight, for
 *   the write paths that change what the upstream would say.
 * - Failures are never kept. A plain read that fails falls back to the held
 *   answer, of any age, when there is one, unless `staleOnError` is false; a
 *   `fresh` read never does.
 */
export interface RevalidatingCache<V> {
  get(key: string, options?: { fresh?: boolean }): Promise<V>;
  invalidate(key: string): void;
  clear(): void;
}

export interface RevalidatingCacheOptions {
  freshMs: number;
  staleMs: number;
  /** Most keys held at once; the least recently stored is dropped first. */
  limit: number;
  /** Answer a failed plain read with the held answer of any age. Defaults to true. */
  staleOnError?: boolean;
  now?: () => number;
  /** Runs a revalidation after the response. Defaults to Next's `after`, else a detached promise. */
  background?: (task: () => Promise<void>) => void;
}

interface Held<V> {
  value: V;
  at: number;
}

interface Pending<V> {
  promise: Promise<V>;
  generation: number;
}

const caches = new Set<RevalidatingCache<unknown>>();

/** Forgets every answer every cache holds, for tests that change what an upstream says between cases. */
export function clearRevalidatingCaches(): void {
  for (const cache of caches) cache.clear();
}

function afterResponse(task: () => Promise<void>): void {
  try {
    after(task);
  } catch {
    // Outside a request there is no response to wait for.
    void task();
  }
}

export function revalidatingCache<V>(
  load: (key: string) => Promise<V>,
  { freshMs, staleMs, limit, staleOnError = true, now = Date.now, background = afterResponse }: RevalidatingCacheOptions
): RevalidatingCache<V> {
  const held = new Map<string, Held<V>>();
  const pending = new Map<string, Pending<V>>();
  const generations = new Map<string, number>();
  /** Keys with a revalidation queued behind a response that has not started yet. */
  const scheduled = new Set<string>();
  let counter = 0;

  const store = (key: string, value: V): void => {
    held.delete(key);
    held.set(key, { value, at: now() });
    scheduled.delete(key);
    if (held.size > limit) held.delete(held.keys().next().value!);
  };

  const start = (key: string): Pending<V> => {
    const generation = ++counter;
    generations.set(key, generation);
    const promise = load(key).then(
      (value) => {
        if (generations.get(key) === generation) store(key, value);
        return value;
      }
    ).finally(() => {
      if (pending.get(key)?.generation === generation) pending.delete(key);
    });
    const entry = { promise, generation };
    pending.set(key, entry);
    if (generations.size > limit * 2) {
      for (const candidate of generations.keys()) {
        if (!held.has(candidate) && !pending.has(candidate)) generations.delete(candidate);
      }
    }
    return entry;
  };

  const shared = (key: string): Promise<V> => (pending.get(key) ?? start(key)).promise;

  /** Reads `key` again behind the response, once however many stale reads ask for it before it runs. */
  const revalidate = (key: string): void => {
    if (pending.has(key) || scheduled.has(key)) return;
    scheduled.add(key);
    background(async () => {
      scheduled.delete(key);
      const entry = held.get(key);
      if (entry !== undefined && now() - entry.at < freshMs) return;
      await shared(key).catch(() => undefined);
    });
  };

  const cache: RevalidatingCache<V> = {
    async get(key, options = {}) {
      if (options.fresh) return start(key).promise;
      const entry = held.get(key);
      const age = entry === undefined ? Infinity : now() - entry.at;
      if (entry !== undefined && age < freshMs) return entry.value;
      if (entry !== undefined && age < staleMs) {
        revalidate(key);
        return entry.value;
      }
      try {
        return await shared(key);
      } catch (cause) {
        const fallback = held.get(key);
        if (staleOnError && fallback !== undefined) return fallback.value;
        throw cause;
      }
    },
    invalidate(key) {
      held.delete(key);
      pending.delete(key);
      scheduled.delete(key);
      generations.set(key, ++counter);
    },
    clear() {
      held.clear();
      pending.clear();
      scheduled.clear();
      generations.clear();
    }
  };
  caches.add(cache as RevalidatingCache<unknown>);
  return cache;
}
