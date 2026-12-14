/**
 * The pages a provider-managed `web_search` call read, in a shape the console
 * can draw as a row of sources under the answer.
 *
 * Both backends report what they read, but differently: the OpenAI adapter
 * returns `{ sources: [{ type: "url", url }] }`, Exa through the gateway returns
 * `{ results: [{ title, url, ... }] }`. The transcript projection stores the
 * already-normalised `{ sources: [{ url, title? }] }`, so a stored turn reads
 * back through the same function as a live one.
 */
export interface WebSearchSource {
  readonly url: string;
  readonly title?: string;
}

const MAX_SOURCES_PER_CALL = 20;
const MAX_TITLE_LENGTH = 200;
/** Query parameters that make a url a bearer credential rather than an address. */
const SIGNED_QUERY_PARAM = /^(x-amz-signature|x-goog-signature|signature|sig|token|access_token|api_key|apikey)$/i;

export function webSearchSources(output: unknown): readonly WebSearchSource[] {
  const record = recordOf(output);
  if (record === undefined) return [];
  const entries = Array.isArray(record.sources)
    ? record.sources
    : Array.isArray(record.results)
      ? record.results
      : [];
  const sources: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const item = recordOf(entry);
    if (item === undefined) continue;
    if (item.type !== undefined && item.type !== "url") continue;
    const url = webUrl(item.url);
    if (url === undefined || seen.has(url)) continue;
    seen.add(url);
    const title = typeof item.title === "string" && item.title.trim().length > 0
      ? item.title.trim().slice(0, MAX_TITLE_LENGTH)
      : undefined;
    sources.push(title === undefined ? { url } : { url, title });
    if (sources.length >= MAX_SOURCES_PER_CALL) break;
  }
  return sources;
}

/** The distinct sources across several calls, first appearance wins. */
export function mergeWebSearchSources(
  groups: readonly (readonly WebSearchSource[])[]
): readonly WebSearchSource[] {
  const merged: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const source of group) {
      if (seen.has(source.url)) continue;
      seen.add(source.url);
      merged.push(source);
    }
  }
  return merged;
}

/** The host a source is shown as, without a leading www. */
export function webSearchSourceHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function webUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 2_048) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
    for (const name of parsed.searchParams.keys()) {
      if (SIGNED_QUERY_PARAM.test(name)) return undefined;
    }
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}
