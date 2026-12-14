import { declaredLogoPages, isProxiedIcon, logoCandidates, publicHost } from "./integration-logo";

// Bump when the lookup order changes.
const STORAGE_KEY = "puffle:integration-logos:v4";
const MAX_ENTRIES = 128;
const FOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3000;
const MAX_PROBES = 4;

interface Entry { src: string | null; expiresAt: number }
const cache = new Map<string, Entry>();
const finding = new Map<string, Promise<string | null>>();
const foreground = new Set<string>();
const listeners = new Map<string, Set<() => void>>();
const queue: { start: () => void; priority: boolean; key: string }[] = [];
let active = 0;
let restored = false;
let persistence: ReturnType<typeof setTimeout> | undefined;

/** Public host only; no paths or credentials. */
export function integrationLogoKey(address: string | null | undefined): string | null {
  const host = publicHost(address);
  return host === null ? null : `https://${host}`;
}

export function subscribeIntegrationLogo(address: string | null, listener: () => void): () => void {
  const key = integrationLogoKey(address);
  if (key === null) return () => {};
  let set = listeners.get(key);
  if (set === undefined) { set = new Set(); listeners.set(key, set); }
  set.add(listener);
  return () => { set.delete(listener); if (set.size === 0) listeners.delete(key); };
}

function notify(key: string) { for (const listener of listeners.get(key) ?? []) listener(); }

function restore() {
  if (restored || typeof window === "undefined") return;
  restored = true;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null || raw.length > 65_536) return;
    const entries: unknown = JSON.parse(raw);
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) return;
    const now = Date.now();
    for (const [address, value] of Object.entries(entries).slice(-MAX_ENTRIES)) {
      const key = integrationLogoKey(address);
      const entry = value as Partial<Entry> | null;
      if (key === null || entry === null || typeof entry !== "object"
        || typeof entry.src !== "string" || typeof entry.expiresAt !== "number" || !(entry.expiresAt > now)
        || !(logoCandidates(key).includes(entry.src) || isProxiedIcon(entry.src))) continue;
      cache.set(key, { src: entry.src, expiresAt: Math.min(entry.expiresAt, now + FOUND_TTL_MS) });
    }
  } catch { /* Storage unavailable or invalid. */ }
}

function persist() {
  if (persistence !== undefined || typeof window === "undefined") return;
  // Batch writes.
  persistence = setTimeout(() => {
    persistence = undefined;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(
        [...cache].filter(([, entry]) => entry.src !== null && entry.expiresAt > Date.now())
      )));
    } catch { /* Memory cache still works. */ }
  }, 0);
}

export function knownIntegrationLogo(address: string | null | undefined): string | null | undefined {
  const key = integrationLogoKey(address);
  if (key === null) return null;
  restore();
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  cache.delete(key);
  if (entry.expiresAt <= Date.now()) return undefined;
  // Mark recently used.
  cache.set(key, entry);
  return entry.src;
}

function remember(key: string, src: string | null) {
  cache.delete(key);
  cache.set(key, { src, expiresAt: Date.now() + (src === null ? MISSING_TTL_MS : FOUND_TTL_MS) });
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  persist();
  notify(key);
}

function drain() {
  while (active < MAX_PROBES && queue.length > 0) queue.shift()!.start();
}

/** Homepage reads share the image budget, including reading the response body. */
function declaredIcon(key: string, page: string, priority: boolean): Promise<unknown> {
  return new Promise(resolve => {
    const job = { key, priority, start: () => {
      active++;
      void (async () => {
        try {
          const response = await fetch(`/api/link-preview?url=${encodeURIComponent(page)}`, {
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) {
            await response.body?.cancel();
            return null;
          }
          return ((await response.json()) as { preview?: { icon?: unknown } }).preview?.icon;
        } catch { return null; }
        finally { active--; drain(); }
      })().then(resolve);
    } };
    enqueue(job);
  });
}

function enqueue(job: (typeof queue)[number]) {
  job.priority ||= foreground.has(job.key);
  const background = job.priority ? queue.findIndex(item => !item.priority) : -1;
  if (background === -1) queue.push(job);
  else queue.splice(background, 0, job);
  drain();
}

/** Loads one image, bounded in time and concurrency. */
function probe(key: string, src: string, priority: boolean, signal?: AbortSignal): Promise<string | null> {
  return new Promise(resolve => {
    let image: HTMLImageElement | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    let settled = false;
    let holding = false;
    const settle = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", cancel);
      if (!started) { const index = queue.indexOf(job); if (index !== -1) queue.splice(index, 1); }
      resolve(loaded ? src : null);
    };
    // A request still on the wire keeps its slot, even once its lookup no
    // longer needs it, so the page never has more than the budget in flight.
    const release = () => {
      if (!holding) return;
      holding = false;
      clearTimeout(timer);
      image!.onload = image!.onerror = null;
      active--;
      drain();
    };
    const cancel = () => settle(false);
    const job = { key, priority, start: () => {
      started = true;
      holding = true;
      active++;
      image = new window.Image();
      image.referrerPolicy = "no-referrer";
      image.decoding = "async";
      image.fetchPriority = "low";
      image.onload = () => { settle(image!.naturalWidth > 0); release(); };
      image.onerror = () => { settle(false); release(); };
      timer = setTimeout(() => { settle(false); image!.removeAttribute("src"); release(); }, PROBE_TIMEOUT_MS);
      image.src = src;
    } };
    if (signal?.aborted) { settle(false); return; }
    signal?.addEventListener("abort", cancel, { once: true });
    enqueue(job);
  });
}

async function discover(key: string, priority: boolean, failedSrc?: string): Promise<string | null> {
  const candidates = logoCandidates(key).filter(src => src !== failedSrc);
  for (const path of new Set(candidates.map(src => new URL(src).pathname))) {
    // All hosts in parallel; the first in order wins.
    const controller = new AbortController();
    const probes = candidates.filter(src => new URL(src).pathname === path)
      .map(src => probe(key, src, priority, controller.signal));
    for (const pending of probes) {
      const found = await pending;
      if (found !== null) { controller.abort(); return found; }
    }
  }
  return discoverDeclared(key, priority, failedSrc);
}

/** Fallback: the icon a homepage declares, via the console's own preview route. */
async function discoverDeclared(key: string, priority: boolean, failedSrc?: string): Promise<string | null> {
  for (const page of declaredLogoPages(key)) {
    const icon = await declaredIcon(key, page, priority);
    if (typeof icon !== "string" || !isProxiedIcon(icon) || icon === failedSrc) continue;
    const found = await probe(key, icon, priority);
    if (found !== null) return found;
  }
  return null;
}

/** One shared lookup per host. */
export function loadIntegrationLogo(address: string | null | undefined,
  options: { background?: boolean; failedSrc?: string; retry?: boolean } = {}): Promise<string | null> {
  const key = integrationLogoKey(address);
  if (key === null || typeof window === "undefined") return Promise.resolve(null);
  const known = knownIntegrationLogo(key);
  if ((options.failedSrc !== undefined && known === options.failedSrc) || (options.retry && known === null)) {
    cache.delete(key);
    persist();
    notify(key);
  } else if (known !== undefined) return Promise.resolve(known);
  if (!options.background) foreground.add(key);
  const running = finding.get(key);
  if (running !== undefined) {
    if (!options.background) {
      for (const job of queue) if (job.key === key) job.priority = true;
      queue.sort((a, b) => Number(b.priority) - Number(a.priority));
    }
    return running;
  }
  const search = discover(key, !options.background, options.failedSrc).then(src => {
    remember(key, src);
    return src;
  }).finally(() => { finding.delete(key); foreground.delete(key); });
  finding.set(key, search);
  return search;
}
