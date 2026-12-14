import { ConnectionOperationError, connectionFailure } from "./connection-errors.ts";

type Row = Record<string, unknown>;

const row = (value: unknown): Row => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const fail = (code: "provider_configuration_invalid") => {
  throw new ConnectionOperationError(connectionFailure(code, "executor"));
};

/** Reject features that can change the validated origin or fetch more source
 * material when Executor compiles the document. */
export function validateOpenApiUpdateDocument(value: unknown, endpoint: string): void {
  const base = new URL(endpoint);
  const visit = (item: unknown): void => {
    if (item === null || typeof item !== "object") return;
    if (Array.isArray(item)) { for (const child of item) visit(child); return; }
    for (const [key, child] of Object.entries(item as Row)) {
      if (key === "$ref" && (typeof child !== "string" || !child.startsWith("#/"))) return fail("provider_configuration_invalid");
      if (key === "servers") {
        if (!Array.isArray(child) || child.length === 0) return fail("provider_configuration_invalid");
        for (const server of child) {
          const url = row(server).url;
          if (typeof url !== "string" || /[{}]/u.test(url)) return fail("provider_configuration_invalid");
          let resolved: URL;
          try { resolved = new URL(url, base); }
          catch { return fail("provider_configuration_invalid"); }
          if (resolved.origin !== base.origin) return fail("provider_configuration_invalid");
        }
        continue;
      }
      visit(child);
    }
  };
  visit(value);
}
