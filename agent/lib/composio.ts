/** Composio's trusted API boundary. Google grants and refresh tokens stay there. */
import { createHash } from "node:crypto";
import type { GeneratedSource, V2ConnectorTemplate } from "@puffle/executor";

export const COMPOSIO_API = "https://backend.composio.dev/api/v3.1";
export const COMPOSIO_GOOGLE = [
  { slug: "gmail-composio", name: "Gmail", toolkit: "gmail", version: "20261010_00",
    reads: ["GMAIL_FETCH_EMAILS", "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", "GMAIL_FETCH_MESSAGE_BY_THREAD_ID", "GMAIL_GET_ATTACHMENT", "GMAIL_GET_PROFILE", "GMAIL_LIST_DRAFTS", "GMAIL_GET_DRAFT", "GMAIL_LIST_LABELS", "GMAIL_LIST_THREADS"],
    writes: ["GMAIL_CREATE_EMAIL_DRAFT", "GMAIL_UPDATE_DRAFT", "GMAIL_SEND_DRAFT", "GMAIL_SEND_EMAIL", "GMAIL_REPLY_TO_THREAD", "GMAIL_ADD_LABEL_TO_EMAIL", "GMAIL_MODIFY_THREAD_LABELS", "GMAIL_MOVE_TO_TRASH", "GMAIL_UNTRASH_MESSAGE", "GMAIL_DELETE_DRAFT"] },
  { slug: "google-drive-composio", name: "Google Drive", toolkit: "googledrive", version: "20261001_00",
    reads: ["GOOGLEDRIVE_FIND_FILE", "GOOGLEDRIVE_FIND_FOLDER", "GOOGLEDRIVE_GET_FILE_METADATA", "GOOGLEDRIVE_DOWNLOAD_FILE", "GOOGLEDRIVE_EXPORT_GOOGLE_WORKSPACE_FILE", "GOOGLEDRIVE_GET_ABOUT", "GOOGLEDRIVE_LIST_SHARED_DRIVES", "GOOGLEDRIVE_LIST_PERMISSIONS", "GOOGLEDRIVE_GENERATE_IDS"],
    writes: ["GOOGLEDRIVE_CREATE_FILE", "GOOGLEDRIVE_CREATE_FILE_FROM_TEXT", "GOOGLEDRIVE_CREATE_FOLDER", "GOOGLEDRIVE_UPLOAD_FROM_URL", "GOOGLEDRIVE_MOVE_FILE", "GOOGLEDRIVE_CREATE_PERMISSION", "GOOGLEDRIVE_UPDATE_PERMISSION", "GOOGLEDRIVE_TRASH_FILE", "GOOGLEDRIVE_UNTRASH_FILE", "GOOGLEDRIVE_GOOGLE_DRIVE_DELETE_FOLDER_OR_FILE_ACTION"] },
  { slug: "google-calendar-composio", name: "Google Calendar", toolkit: "googlecalendar", version: "20261010_00",
    reads: ["GOOGLECALENDAR_LIST_CALENDARS", "GOOGLECALENDAR_EVENTS_LIST", "GOOGLECALENDAR_EVENTS_GET", "GOOGLECALENDAR_FREE_BUSY_QUERY", "GOOGLECALENDAR_FIND_FREE_SLOTS", "GOOGLECALENDAR_GET_CURRENT_USER"],
    writes: ["GOOGLECALENDAR_CREATE_EVENT", "GOOGLECALENDAR_UPDATE_EVENT", "GOOGLECALENDAR_PATCH_EVENT", "GOOGLECALENDAR_DELETE_EVENT"] },
] as const;

export type ComposioRegistration = typeof COMPOSIO_GOOGLE[number];
export const composioRegistration = (slug: string) => COMPOSIO_GOOGLE.find(item => item.slug === slug) ?? null;

export class ComposioError extends Error {
  readonly status: number;
  constructor(status: number = 503) { super("Composio request could not be completed."); this.status = status; }
}

export function composioApiKey(): string {
  const key = process.env.PUFFLE_COMPOSIO_API_KEY?.trim();
  if (!key) throw new ComposioError();
  return key;
}

/** The project key authenticates infrastructure; this identity selects one tenant's account. */
export function composioUserId(orgId: string, subject: string, connection: string): string {
  return `puffle_${createHash("sha256").update(JSON.stringify([orgId, subject, connection])).digest("hex")}`;
}

export async function composioRequest(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", fetcher: typeof fetch = fetch): Promise<Record<string, unknown>> {
  if (!path.startsWith("/") || path.startsWith("//")) throw new ComposioError(400);
  try {
    const response = await fetcher(`${COMPOSIO_API}${path}`, {
      method, headers: { "x-api-key": composioApiKey(), "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000), redirect: "error",
    });
    if (!response.ok) throw new ComposioError(response.status);
    if (response.status === 204) return {};
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ComposioError(502);
    return value as Record<string, unknown>;
  } catch (cause) {
    // Fetch failures and upstream bodies can contain credentials. Never propagate them.
    console.warn("Composio request failed", { operation: path.startsWith("/tools/") ? "tools"
      : path.startsWith("/tool_router/session") ? path.endsWith("/link") ? "link" : "session" : "account",
      status: cause instanceof ComposioError ? cause.status : 503 });
    throw cause instanceof ComposioError ? cause : new ComposioError();
  }
}

const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/u.test(value);
export function composioConnectUrl(value: unknown): string {
  if (typeof value !== "string") throw new ComposioError(502);
  let url: URL;
  try { url = new URL(value); } catch { throw new ComposioError(502); }
  if (url.protocol !== "https:" || url.username || url.password
    || !["connect.composio.dev", "app.composio.dev", "backend.composio.dev"].includes(url.hostname)) throw new ComposioError(502);
  return url.href;
}

export async function startComposioLink(registration: ComposioRegistration, userId: string, callbackUrl: string) {
  const session = await composioRequest("/tool_router/session", {
    user_id: userId, toolkits: { enable: [registration.toolkit] },
    manage_connections: { enable: false }, workbench: { enable: false },
    proxy_execute: { enable: false }, instant: false,
  });
  if (!identifier(session.session_id)) throw new ComposioError(502);
  // No auth-config override or custom scopes: this must use Composio's managed Google app.
  const link = await composioRequest(`/tool_router/session/${session.session_id}/link`, {
    toolkit: registration.toolkit, callback_url: callbackUrl,
  });
  if (!identifier(link.connected_account_id)) throw new ComposioError(502);
  return { accountId: link.connected_account_id, url: composioConnectUrl(link.redirect_url) };
}

export function verifiedComposioAccount(value: Record<string, unknown>, registration: ComposioRegistration, userId: string, accountId: string): void {
  verifiedComposioOwnership(value, registration, userId, accountId);
  const config = value.auth_config as Record<string, unknown> | undefined;
  if (value.status !== "ACTIVE" || value.is_disabled === true || config?.is_disabled === true) throw new ComposioError(403);
}

export function verifiedComposioOwnership(value: Record<string, unknown>, registration: ComposioRegistration, userId: string, accountId: string): void {
  const toolkit = value.toolkit as Record<string, unknown> | undefined;
  const config = value.auth_config as Record<string, unknown> | undefined;
  if (value.id !== accountId || value.user_id !== userId || toolkit?.slug !== registration.toolkit
    || config?.is_composio_managed !== true) throw new ComposioError(403);
}

export async function removeComposioAccount(registration: ComposioRegistration, userId: string, accountId: string): Promise<void> {
  if (!identifier(accountId)) throw new ComposioError(400);
  try {
    verifiedComposioOwnership(await composioRequest(`/connected_accounts/${accountId}`), registration, userId, accountId);
    await composioRequest(`/connected_accounts/${accountId}`, undefined, "DELETE");
  } catch (cause) { if (!(cause instanceof ComposioError) || cause.status !== 404) throw cause; }
}

export async function checkComposioAccount(registration: ComposioRegistration, userId: string, accountId: string) {
  if (!identifier(accountId)) throw new ComposioError(400);
  const value = await composioRequest(`/connected_accounts/${accountId}`);
  verifiedComposioAccount(value, registration, userId, accountId);
  // Identify the actual Google account through a fixed read, never the Puffle login or an alias.
  const tool = registration.toolkit === "gmail" ? "GMAIL_GET_PROFILE"
    : registration.toolkit === "googledrive" ? "GOOGLEDRIVE_GET_ABOUT" : "GOOGLECALENDAR_GET_CURRENT_USER";
  const result = await composioRequest(`/tools/execute/${tool}`, {
    connected_account_id: accountId, user_id: userId, version: registration.version,
    arguments: registration.toolkit === "gmail" ? { user_id: "me" }
      : registration.toolkit === "googledrive" ? { fields: "user(emailAddress)" } : {},
  });
  if (result.successful !== true || result.error) throw new ComposioError(403);
  const data = result.data as Record<string, unknown> | undefined;
  const user = data?.user as Record<string, unknown> | undefined;
  const email = data?.emailAddress ?? data?.email ?? data?.email_address ?? user?.emailAddress ?? user?.email
    ?? data?.account_id ?? data?.account_identifier ?? data?.primary_calendar_id ?? data?.id;
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) || email.length > 254) throw new ComposioError(502);
  return email;
}

export function composioTemplate(registration: ComposioRegistration): V2ConnectorTemplate {
  return { slug: registration.slug, name: registration.name, kind: "mcp", endpoint: COMPOSIO_API,
    auth: [{ kind: "environment", fields: [
      { name: "apiKey", label: "Composio project key" },
      { name: "userId", label: "Account owner" },
      { name: "connectedAccountId", label: "Connected account" },
    ] }] };
}

/** Native tools use provider schemas, with reviewed effect classifications rather than MCP hints. */
export async function composioConnectorSource(registration: ComposioRegistration): Promise<GeneratedSource> {
  const tools = await Promise.all([...registration.reads, ...registration.writes].map(async slug => {
    const item = await composioRequest(`/tools/${slug}?version=${registration.version}`);
    const toolkit = item.toolkit as Record<string, unknown> | undefined;
    if (item.slug !== slug || toolkit?.slug !== registration.toolkit || item.version !== registration.version) throw new ComposioError(502);
    return { slug, description: typeof item.description === "string" ? item.description : slug,
      input: composioInputSchema(item.input_parameters), readOnly: (registration.reads as readonly string[]).includes(slug),
      destructive: /(?:DELETE|TRASH)(?:_|$)/u.test(slug) && !slug.includes("UNTRASH") };
  }));
  return { files: [{ path: "index.ts", content: composioSourceCode(registration, tools) }],
    toolCount: tools.length + (registration.toolkit === "googledrive" ? 1 : 0) };
}

/** API versions expose either JSON Schema or a field map with required flags. Keep both forms. */
export function composioInputSchema(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return { type: "object", properties: {}, additionalProperties: false };
  if (typeof input !== "object" || Array.isArray(input)) throw new ComposioError(502);
  const raw = input as Record<string, unknown>;
  const standard = typeof raw.type === "string" || Array.isArray(raw.type) || typeof raw.$schema === "string"
    || typeof raw.$ref === "string" || Array.isArray(raw.anyOf) || Array.isArray(raw.oneOf)
    || (raw.type === undefined && raw.properties !== undefined);
  const schema = standard ? raw : { type: "object", properties: raw,
    required: Object.entries(raw).filter(([, value]) => (value as { required?: unknown })?.required === true).map(([name]) => name) };
  return { ...(composioPublishedSchema(schema) as Record<string, unknown>), additionalProperties: false };
}

/** Also handles existing deployed definitions without replacing their accounts. */
export function composioPublishedSchema<T>(input: T): T {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value === null || typeof value !== "object") return value;
    const schema = value as Record<string, unknown>;
    // Composio's UI annotations are not JSON Schema keywords. Normalize only
    // schema nodes, preserving property names and literal defaults/examples.
    const maps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
    const children = new Set(["items", "additionalProperties", "unevaluatedProperties", "propertyNames", "contains", "not", "if", "then", "else"]);
    const lists = new Set(["anyOf", "allOf", "oneOf", "prefixItems"]);
    const result = Object.fromEntries(Object.entries(schema).filter(([key, value]) =>
      value !== "$undefined" && !(key === "type" && value === "") && !(key === "required" && typeof value === "boolean")
      && !["requiredFields", "human_parameter_name", "human_parameter_description", "file_uploadable"].includes(key)).map(([key, value]) => {
      if (maps.has(key) && value !== null && typeof value === "object" && !Array.isArray(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([name, child]) => [name, normalize(child)]))];
      }
      return [key, children.has(key) || lists.has(key) ? normalize(value) : value];
    }));
    if (schema.properties && typeof schema.properties === "object") {
      const required = Array.isArray(schema.required) ? schema.required : Array.isArray(schema.requiredFields) ? schema.requiredFields
        : Object.entries(schema.properties).filter(([, value]) => (value as { required?: unknown })?.required === true).map(([name]) => name);
      if (required.length) result.required = required;
    }
    return result;
  };
  return normalize(input) as T;
}

export interface ComposioToolDefinition { slug: string; description: string; input: unknown; readOnly: boolean; destructive: boolean }

const COMPOSIO_FILE_ARGUMENT_GUARD = `      const checkFileKeys = value => {
        if (value === null || typeof value !== "object") return false;
        if (Array.isArray(value)) return value.some(checkFileKeys);
        return typeof value.s3key === "string" && value.s3key.startsWith("upload-file:") || Object.values(value).some(checkFileKeys);
      };
      if (checkFileKeys(arguments_)) return { ok: false, error: { code: "InvalidFileReference", message: "A Puffle attachment ID is not a Composio file key. First stage the file in the current Composio project and use its returned s3key. For binary Drive files, use mutations.uploadFileBytes with bodyBase64 from a sandbox file instead. Nothing was sent." } };
`;

/** Upgrade only an exact reviewed generated connector. Keep its provider and tools
 * unchanged so saved account selections and policy bindings remain valid. */
export function composioRuntimeUpgrade(registration: ComposioRegistration, files: readonly { path: string; content: string }[], options: { includeCurrent?: boolean } = {}): string | null {
  if (files.length !== 1 || files[0]?.path !== "index.ts") return null;
  const source = files[0].content;
  const match = /^const definitions = (.+);$/mu.exec(source);
  if (!match) return null;
  try {
    const tools: unknown = JSON.parse(match[1]!);
    if (!Array.isArray(tools) || tools.some(tool => !tool || typeof tool !== "object"
      || typeof tool.slug !== "string" || typeof tool.description !== "string"
      || typeof tool.readOnly !== "boolean" || typeof tool.destructive !== "boolean")) return null;
    const updated = composioSourceCode(registration, tools);
    const previous = updated.replace(COMPOSIO_FILE_ARGUMENT_GUARD, "");
    const reviewed = [previous, previous.replace('redirect: "manual"', 'redirect: "error"'), updated.replace('redirect: "manual"', 'redirect: "error"')];
    return reviewed.includes(source) || options.includeCurrent === true && source === updated ? updated : null;
  } catch { return null; }
}

export function composioSourceCode(registration: ComposioRegistration, tools: readonly ComposioToolDefinition[]): string {
  const allowed = new Set<string>([...registration.reads, ...registration.writes]);
  if (tools.some(tool => !allowed.has(tool.slug) || tool.readOnly !== (registration.reads as readonly string[]).includes(tool.slug))) throw new ComposioError(400);
  return `import { defineApp, defineProvider, secrets, object, string, query, mutation, jsonSchema, accountOperations, ProviderError } from "apps";
import { always } from "apps/operations/approval";
const provider = defineProvider({ name: ${JSON.stringify(registration.name)}, auth: {
  environment: secrets({ label: "Managed Google account", fields: object({ apiKey: string(), userId: string(), connectedAccountId: string() }) })
} });
const definitions = ${JSON.stringify(tools)};
export default defineApp({ accounts: { service: provider.many() } }, async ({ accounts, signal }) =>
  accountOperations(accounts.service, async account => {
    const request = async (path, body) => {
      let response;
      try { response = await fetch(${JSON.stringify(COMPOSIO_API)} + path, {
        method: body === undefined ? "GET" : "POST", redirect: "manual",
        headers: { "x-api-key": account.fields.apiKey, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)])
      }); } catch { throw new Error("Google request interrupted; check its outcome before retrying a write."); }
      if (!response.ok) throw new ProviderError({ reason: response.status === 401 ? "unauthorized" : response.status === 429 ? "rate_limited" : "rejected", status: response.status, accountId: account.id });
      try { return await response.json(); } catch { throw new Error("Google returned an unreadable result; check its outcome before retrying a write."); }
    };
    const verify = async () => {
      const current = await request("/connected_accounts/" + encodeURIComponent(account.fields.connectedAccountId));
      if (current.id !== account.fields.connectedAccountId || current.user_id !== account.fields.userId
        || current.toolkit?.slug !== ${JSON.stringify(registration.toolkit)} || current.status !== "ACTIVE"
        || current.is_disabled === true || current.auth_config?.is_composio_managed !== true || current.auth_config?.is_disabled === true)
        throw new ProviderError({ reason: "unauthorized", accountId: account.id });
    };
    const run = async (tool, arguments_) => {
${COMPOSIO_FILE_ARGUMENT_GUARD}      await verify();
      const result = await request("/tools/execute/" + tool, {
        connected_account_id: account.fields.connectedAccountId, user_id: account.fields.userId,
        version: ${JSON.stringify(registration.version)}, arguments: arguments_
      });
      if (result.successful !== true || result.error) throw new ProviderError({ reason: "rejected", accountId: account.id });
      return result.data;
    };
    const operations = { queries: {}, mutations: {} };
    for (const tool of definitions) {
      const make = tool.readOnly ? query : mutation;
      operations[tool.readOnly ? "queries" : "mutations"][tool.slug] = make({
        input: jsonSchema(tool.input), description: tool.description, approval: always(),
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.destructive }
      }, async (_context, input) => run(tool.slug, input));
    }
    ${registration.toolkit === "googledrive" ? `operations.mutations.uploadFileBytes = mutation({
      description: "Upload or replace a binary Drive file up to 3 MB. For creation, first get a fileId from GOOGLEDRIVE_GENERATE_IDS and reuse it on retries. This does not edit native Docs, Sheets or Slides content.",
      approval: always(), input: jsonSchema({ type: "object", additionalProperties: false,
        properties: { fileId: { type: "string", pattern: "^[A-Za-z0-9_-]+$", maxLength: 200 },
          replaceExisting: { type: "boolean" }, name: { type: "string", maxLength: 1024 },
          contentType: { type: "string", maxLength: 256, pattern: "^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$" },
          bodyBase64: { type: "string", maxLength: 4194304, pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$" } },
        required: ["fileId", "replaceExisting", "contentType", "bodyBase64"] })
    }, async (_context, input) => {
      await verify();
      let base64 = input.bodyBase64;
      let contentType = input.contentType;
      let endpoint = "https://www.googleapis.com/upload/drive/v3/files/" + encodeURIComponent(input.fileId) + "?uploadType=media";
      let method = "PATCH";
      if (!input.replaceExisting) {
        const boundary = "puffle_composio_" + crypto.randomUUID();
        const metadata = JSON.stringify({ id: input.fileId, name: input.name || "Untitled" });
        const prefix = "--" + boundary + "\\r\\nContent-Type: application/json; charset=UTF-8\\r\\n\\r\\n" + metadata
          + "\\r\\n--" + boundary + "\\r\\nContent-Type: " + contentType + "\\r\\n\\r\\n";
        const bytes = new TextEncoder().encode(prefix);
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        binary += atob(base64) + "\\r\\n--" + boundary + "--\\r\\n";
        base64 = btoa(binary);
        contentType = "multipart/related; boundary=" + boundary;
        endpoint = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart";
        method = "POST";
      }
      const result = await request("/tools/execute/proxy", { endpoint, method,
        connected_account_id: account.fields.connectedAccountId, user_id: account.fields.userId,
        binary_body: { base64, content_type: contentType } });
      if (!(result.status >= 200 && result.status < 300)) throw new ProviderError({ reason: "rejected", accountId: account.id });
      return result.data;
    });` : ""}
    return operations;
  }, { signal })
);
`;
}
