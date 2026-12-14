/**
 * A provider's 401, 403 or 429 proves the provider did nothing only when the
 * connector call was that one request. An app generated from an OpenAPI
 * document makes exactly one HTTP request per operation (redirects are not
 * followed), so its refusal proves nothing was done. A hand-written connector
 * may have changed something before a later request was refused, so its
 * refusal proves nothing. The source is checked against the template's exact
 * shape: any edit, extra file or generated OAuth code fails the check.
 */

import { APPROVAL_WRAPPER, approveGeneratedIndex, declareOperationKinds } from "./templates/source.ts";

const ALLOWED_FILES = new Set(["index.ts", "operations.json", "package.json", "provider.ts"]);

const json = (text: string): boolean => {
  try { JSON.parse(text); return true; } catch { return false; }
};

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

function indexMatches(content: string, hasAccount: boolean): boolean {
  const pattern = new RegExp(`^${escape(`import { defineApp${hasAccount ? ", accountOperations" : ""} } from "apps"\nimport { openapiOperations } from "apps/openapi"\n${hasAccount ? 'import { provider } from "./provider.ts"\n' : ""}import operations from "./operations.json"\n\nexport default defineApp({ accounts: ${hasAccount ? "{ service: provider.many() }" : "{}"} }, async ({ accounts, signal }) =>\n  ${hasAccount ? "accountOperations(accounts.service, async (account) => " : ""}openapiOperations({\n    operations,\n    methods: `)}(?<methods>[\\s\\S]*?)${escape(",\n    oauth: ")}(?<oauth>[\\s\\S]*?)${escape(`,\n${hasAccount ? "    account,\n" : ""}    signal,\n  })${hasAccount ? ", { signal })" : ""},\n)\n`)}$`, "u");
  const match = pattern.exec(content);
  if (match?.groups === undefined) return false;
  const { methods, oauth } = match.groups;
  if (methods === undefined || oauth === undefined || !json(methods) || !json(oauth)) return false;
  // Generated OAuth declarations are code, so only key-based apps are proven.
  const names = JSON.parse(oauth) as unknown;
  return Array.isArray(names) && names.length === 0;
}

const QUOTED = String.raw`"(?:[^"\\]|\\.)*"`;
const FIELD = String.raw`\[${QUOTED}\]: string\(\{ minLength: 1 \}\)`;
const SECRET_LINE = new RegExp(String.raw`^  \[${QUOTED}\]: secrets\(\{ label: ${QUOTED}, fields: object\(\{ ${FIELD}(?:, ${FIELD})* \}\) \}\)$`, "u");
const PROVIDER_HEADER = new RegExp(String.raw`^export const provider = defineProvider\(\{ name: ${QUOTED}, auth: \{$`, "u");

function providerMatches(content: string): boolean {
  const lines = content.split("\n");
  if (lines[0] !== 'import { defineProvider, object, string, secrets, oauth2 } from "apps"' || lines[1] !== ""
    || !PROVIDER_HEADER.test(lines[2] ?? "") || lines.at(-2) !== "} })" || lines.at(-1) !== "") return false;
  const auth = lines.slice(3, -2);
  if (auth.length === 0) return false;
  return auth.every((line, index) => {
    const last = index === auth.length - 1;
    if (!last && !line.endsWith(",")) return false;
    return SECRET_LINE.test(last ? line : line.slice(0, -1));
  });
}

/**
 * Puffle deploys a generated index wrapped in its approval contract, with
 * declared operation kinds (templates/source.ts). Undo both, then require that
 * applying them again reproduces the deployed file exactly, so the only code
 * accepted is the template's and Puffle's own wrapper.
 */
function templateIndex(content: string | undefined): string | undefined {
  if (content === undefined || !content.includes(APPROVAL_WRAPPER)) return content;
  let base = content
    .replace('from "apps"\nimport { withApproval } from "apps"', 'from "apps"')
    .replace(`${APPROVAL_WRAPPER}\nexport default defineApp`, "export default defineApp")
    .replace("approve(await openapiOperations({", "openapiOperations({")
    .replace("})), { signal })", "}), { signal })")
    .replace(/  \}\)\),\n\)\s*$/u, "  }),\n)\n");
  let kinds: Record<string, "query" | "mutation"> | undefined;
  const declared = /    signal,\n  \}, (\{[^\n]*\})\), \{ signal \}\)/u.exec(base);
  if (declared !== null) {
    try { kinds = JSON.parse(declared[1]!) as Record<string, "query" | "mutation">; } catch { return undefined; }
    base = base.replace(declared[0], "    signal,\n  }), { signal })");
  }
  try { return approveGeneratedIndex(declareOperationKinds(base, kinds)) === content ? base : undefined; }
  catch { return undefined; }
}

export function singleRequestOperations(files: readonly { readonly path: string; readonly content: string }[]): boolean {
  if (files.some(file => !ALLOWED_FILES.has(file.path)) || new Set(files.map(file => file.path)).size !== files.length) return false;
  const file = (path: string) => files.find(entry => entry.path === path)?.content;
  const index = templateIndex(file("index.ts"));
  const operations = file("operations.json");
  const provider = file("provider.ts");
  const packageJson = file("package.json");
  if (index === undefined || operations === undefined || !json(operations)) return false;
  if (packageJson !== undefined && !json(packageJson)) return false;
  return provider === undefined ? indexMatches(index, false) : indexMatches(index, true) && providerMatches(provider);
}

const proven = new WeakSet<object>();

/** Host-held proof that a provider refused before acting; a connector or model cannot create it. */
export function markProviderRefusal<T extends object>(value: T): T {
  proven.add(value);
  return value;
}

export function isProvenProviderRefusal(value: unknown): boolean {
  return value !== null && typeof value === "object" && proven.has(value);
}
