import { redactSensitiveText } from "@puffle/memory";
import { namesACredential } from "./executor-sensitive-fields.ts";

/** Keep useful fields from an oversized confirmed answer without exposing a prefix of an omitted value. */
export function fixedOutputPreview(value: unknown): string | undefined {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined || Buffer.byteLength(encoded) <= 65_536) return undefined;
    let remaining = 20_000;
    let visited = 0;
    let omitted = 0;
    const spend = (bytes: number) => {
      if (bytes > remaining) return false;
      remaining -= bytes;
      return true;
    };
    const marker = () => { omitted++; return spend(11) ? "[omitted]" : undefined; };
    const metadata = new Set(["nextPageToken", "next_page_token", "nextCursor", "next_cursor", "cursor", "pageToken", "page_token", "next", "hasMore", "has_more", "total", "total_count", "pageInfo", "startCursor", "endCursor", "hasNextPage", "hasPreviousPage", "totalCount"]);
    const walk = (item: unknown, depth: number, field?: string): unknown => {
      if (++visited > 2_048 || depth > 8) return marker();
      if (typeof item === "string") {
        const pagination = metadata.has(field ?? "");
        if (Buffer.byteLength(JSON.stringify(item)) > (pagination ? 4_096 : 256)) return marker();
        const safe = redactSensitiveText(item, !pagination);
        if (spend(Buffer.byteLength(JSON.stringify(safe)))) return safe;
        omitted++;
        return undefined;
      }
      if (item === null || typeof item !== "object") {
        const text = JSON.stringify(item);
        return text !== undefined && spend(Buffer.byteLength(text)) ? item : marker();
      }
      if (!spend(2)) return marker();
      if (Array.isArray(item)) {
        const out: unknown[] = [];
        for (const entry of item.slice(0, 128)) {
          if (!spend(1)) break;
          let value = entry;
          if (field === "content" && entry !== null && typeof entry === "object" && !Array.isArray(entry)
            && "type" in entry && entry.type === "text" && "text" in entry && typeof entry.text === "string") {
            try {
              const decoded: unknown = JSON.parse(entry.text);
              // MCP often wraps a structured answer in text. Scrub its fields with the same bounded walk.
              if (decoded !== null && typeof decoded === "object") value = { ...entry, text: decoded };
            } catch { /* Plain text remains subject to the whole-value limit below. */ }
          }
          const part = walk(value, depth + 1);
          if (part === undefined) break;
          out.push(part);
        }
        omitted += item.length - out.length;
        return out;
      }
      const out = Object.create(null) as Record<string, unknown>;
      const all = Object.keys(item).sort();
      const keys = [...all.filter(key => metadata.has(key)), ...all.filter(key => !metadata.has(key)).slice(0, 2_048)];
      omitted += all.length - keys.length;
      for (const key of keys) {
        if ((!metadata.has(key) && namesACredential(key)) || redactSensitiveText(key, false) !== key) { omitted++; continue; }
        if (Buffer.byteLength(key) > 256 || !spend(Buffer.byteLength(JSON.stringify(key)) + 2)) { omitted++; continue; }
        const part = walk((item as Record<string, unknown>)[key], depth + 1, key);
        if (part !== undefined) out[key] = part;
      }
      return out;
    };
    const data = walk(value, 0);
    return JSON.stringify({ partial: true, omittedValues: omitted, data });
  } catch {
    // Previewing must never turn a confirmed provider action into a failure.
    return undefined;
  }
}
