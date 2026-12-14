import { isDeepStrictEqual } from "node:util";

interface SourceFile { path: string; content: string }
type Operation = Record<string, unknown>;

/** Only the generated operation manifest may change. Provider identity, account
 * slots, credential placement, approval wrapping and executable source stay exact. */
export function additiveOpenApiSourceUpdate(
  current: readonly SourceFile[],
  proposed: readonly SourceFile[]
): { addedToolCount: number; toolCount: number } | null {
  const manifest = "operations.json";
  const files = (source: readonly SourceFile[]) => source
    .filter(file => file.path !== manifest).map(file => [file.path, file.content]).sort();
  if (!isDeepStrictEqual(files(current), files(proposed))
    || new Set(current.map(file => file.path)).size !== current.length
    || new Set(proposed.map(file => file.path)).size !== proposed.length) return null;
  const operations = (source: readonly SourceFile[]): Map<string, Operation> | null => {
    const file = source.find(file => file.path === manifest);
    if (!file) return null;
    let value: unknown;
    try { value = JSON.parse(file.content); } catch { return null; }
    if (!Array.isArray(value) || value.length === 0 || value.length > 200) return null;
    const result = new Map<string, Operation>();
    for (const item of value) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const operation = item as Operation;
      if (typeof operation.name !== "string" || !operation.name
        || result.has(operation.name) || typeof operation.baseUrl !== "string"
        || typeof operation.path !== "string" || !operation.path.startsWith("/")) return null;
      result.set(operation.name, operation);
    }
    return result;
  };
  const before = operations(current), after = operations(proposed);
  if (!before || !after) return null;
  const origins = new Set([...before.values()].map(operation => operation.baseUrl));
  if (origins.size !== 1) return null;
  for (const [name, operation] of before) {
    if (!isDeepStrictEqual(operation, after.get(name))) return null;
  }
  for (const operation of after.values()) {
    if (!origins.has(operation.baseUrl)) return null;
  }
  return { addedToolCount: after.size - before.size, toolCount: after.size };
}
