/**
 * The public origin a deployed connector app talks to, read back from the
 * source Puffle generated for it, so the console can show the provider's own
 * logo instead of a generated tile.
 *
 * Only the origin leaves this function. A connector address can carry a key in
 * its path, and a logo needs nothing but the host. A remote MCP or GraphQL app
 * names its address as the `url:` of its operations call; an OpenAPI app pins
 * one `baseUrl` on every operation in `operations.json`. Anything else, such as
 * a local stdio command, has no address and answers null.
 */
export function connectorDisplayOrigin(files: readonly { path: string; content: string }[]): string | null {
  const operations = files.find(file => file.path === "operations.json")?.content;
  if (operations !== undefined) {
    try {
      const parsed = JSON.parse(operations) as unknown;
      const first = Array.isArray(parsed) ? (parsed[0] as { baseUrl?: unknown } | undefined) : undefined;
      return publicOrigin(first?.baseUrl);
    } catch {
      return null;
    }
  }
  const index = files.find(file => file.path === "index.ts")?.content;
  const line = index?.split("\n").find(each => /^\s*url: /u.test(each));
  if (line === undefined) return null;
  // The expression may wrap the address, for a query credential or a per-account
  // region; its first https string literal is still the provider's own address.
  for (const [literal] of line.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
    let value: unknown;
    try { value = JSON.parse(literal); } catch { continue; }
    const origin = publicOrigin(value);
    if (origin !== null) return origin;
  }
  return null;
}

function publicOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === "" ? url.origin : null;
  } catch {
    return null;
  }
}
