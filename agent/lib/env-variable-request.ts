import { query } from "@puffle/memory";
import { z } from "zod";
import type { ApprovalIntent } from "./approval-intent.ts";
import { assertPublicHttpsUrl, keyedApiRequest } from "./mcp-client.ts";
import { MCP_CALL_TIMEOUT_MS } from "./mcp-timeouts.ts";
import { REDACTED, secretForms, secretMatcher } from "./secret-forms.ts";
import { envVariablesWithoutHost, openEnvVariablesForRequest, usableEnvVariables, type EnvVariableRuntimeScope } from "./org-env-variables.ts";

/**
 * One HTTPS request sent with the workspace's environment variables. The
 * model writes `$NAME` or `${NAME}` in a header, or as the whole value of one
 * query parameter; the runtime opens the value here, outside the sandbox,
 * attaches it only when the request goes to that variable's own allowed host,
 * never follows a redirect with it, and scrubs it from the answer before
 * anything reaches the model.
 *
 * Where a value may go is narrow on purpose. A body, a path or a free-form
 * query value is content a service may store and show to others, so a key put
 * there could be published by the very host it trusts. Each variable is
 * placed once, so one request cannot both authenticate with a key and carry
 * it somewhere else.
 *
 * This is not a general HTTP client: a request that references no variable is
 * refused, so public reads stay on web_fetch and connected services stay on
 * the executor.
 */

export const ENV_REQUEST_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type EnvRequestMethod = (typeof ENV_REQUEST_METHODS)[number];

export const envRequestSchema = z.object({
  url: z.string().min(1).max(4_000)
    .describe("The full https URL. A variable may only be the whole value of one query parameter, e.g. ?key=$NAME; never in the host or path."),
  method: z.enum(ENV_REQUEST_METHODS).optional().describe("Defaults to GET. Anything but GET or HEAD asks the person first."),
  headers: z.record(z.string(), z.string().max(8_000)).optional()
    .describe("Request headers, e.g. { \"Authorization\": \"Bearer $OPENAI_API_KEY\" }."),
  body: z.string().max(200_000).optional().describe("The request body as text, usually JSON. It can never contain a variable.")
}).strict();
export type EnvRequest = z.infer<typeof envRequestSchema>;

/** The most of an answer handed back to the model. */
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_RESPONSE_TEXT = 100_000;
const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const WHOLE_REFERENCE = /^(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,256}$/;
/** Headers the transport owns, or that would carry the request somewhere else or change its method. */
const RESERVED_HEADERS = new Set([
  "host", "content-length", "connection", "transfer-encoding", "upgrade", "te", "trailer", "proxy-authorization", "keep-alive",
  "x-http-method-override", "x-http-method", "x-method-override"
]);
/** How much of the address the approval card shows. */
const CARD_ADDRESS_LIMIT = 200;

export function envRequestMethod(request: EnvRequest): EnvRequestMethod {
  return request.method ?? "GET";
}

/** Whether the request can change something on the other side, and so needs a person's yes. */
export function envRequestIsWrite(request: EnvRequest): boolean {
  const method = envRequestMethod(request);
  return method !== "GET" && method !== "HEAD";
}

function namesIn(text: string): string[] {
  return [...text.matchAll(REFERENCE)].map((match) => match[1] ?? match[2]);
}

/** Every name written as `$NAME` or `${NAME}` anywhere in the request. */
export function referencedEnvVariableNames(request: EnvRequest): string[] {
  const names = new Set<string>(namesIn(request.url));
  for (const value of Object.values(request.headers ?? {})) for (const name of namesIn(value)) names.add(name);
  if (request.body !== undefined) for (const name of namesIn(request.body)) names.add(name);
  return [...names];
}

function substitute(text: string, values: ReadonlyMap<string, string>, encode: (value: string) => string = (value) => value): string {
  return text.replace(REFERENCE, (whole, braced: string | undefined, bare: string | undefined) => {
    const value = values.get(braced ?? bare ?? "");
    return value === undefined ? whole : encode(value);
  });
}

/**
 * Scrubs every string in a parsed answer, keys included. JSON can spell a
 * value with escapes the raw text scrub never sees (`\/`, `+`), and
 * parsing turns them back into the value itself.
 */
function scrubParsed(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  // A value made of digits comes back as a JSON number, which no string scrub sees.
  if (typeof value === "number" || typeof value === "boolean") {
    const text = String(value);
    return scrub(text) === text ? value : REDACTED;
  }
  if (Array.isArray(value)) return value.map((item) => scrubParsed(item, scrub));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key), scrubParsed(item, scrub)]));
  }
  return value;
}

type TargetCheck = { ok: true; url: URL } | { ok: false; message: string };

/** The destination before any value is attached: https, a named host, no port, fragment or credentials in the URL. */
function checkTarget(raw: string): TargetCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, message: "that is not a full URL." };
  }
  if (url.protocol !== "https:") return { ok: false, message: "the URL has to be https, so the value is never sent in the clear." };
  if (url.username !== "" || url.password !== "" || url.port !== "" || url.hash !== "") {
    return { ok: false, message: "the URL cannot carry a user name, password, port or #fragment." };
  }
  if (url.hostname.includes("$")) return { ok: false, message: "a variable cannot choose the host; write the host out in full." };
  return { ok: true, url };
}

export type EnvRequestPlan =
  | {
      ok: true;
      host: string;
      method: EnvRequestMethod;
      variables: string[];
      /** What the approval card says will be sent, in words. Never a value. */
      summary: string;
    }
  | { ok: false; message: string };

/** A path as a person would read it; a malformed escape is read as written. */
function readablePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function cardAddress(url: URL): string {
  const address = `${url.hostname}${url.pathname === "/" ? "" : url.pathname}${url.search}`;
  return address.length > CARD_ADDRESS_LIMIT ? `${address.slice(0, CARD_ADDRESS_LIMIT)}...` : address;
}

/**
 * Decides, without opening a single value, whether this request may go: it
 * names at least one variable this turn may use, every such variable allows
 * exactly this host, and each sits once in a header or as one query
 * parameter's whole value. The approval card is shown only for a plan that
 * passes, so a person is never asked about a request that would be refused.
 */
export async function planEnvRequest(scope: EnvVariableRuntimeScope, request: EnvRequest): Promise<EnvRequestPlan> {
  const target = checkTarget(request.url);
  if (!target.ok) return target;
  const referenced = referencedEnvVariableNames(request);
  if (referenced.length === 0) {
    return { ok: false, message: "this request names no environment variable. Put the variable as $NAME in a header. A request without one uses web_fetch or a connected service instead." };
  }
  const usable = (await usableEnvVariables(scope)).filter((variable) => referenced.includes(variable.name));
  const hostless = (await envVariablesWithoutHost(scope)).filter((name) => referenced.includes(name) && !usable.some((variable) => variable.name === name));
  if (hostless.length > 0) {
    // Saved, but stored only: say exactly what to change rather than "not found".
    return { ok: false, message: `${hostless.join(", ")} ${hostless.length === 1 ? "is" : "are"} saved without an allowed host, so Puffle cannot send ${hostless.length === 1 ? "it" : "them"} anywhere yet. Ask the person to open Settings, Environment, edit the variable and set its allowed host (for example api.openai.com), entering the value again.` };
  }
  if (usable.length === 0) {
    return { ok: false, message: `${referenced.map((name) => `$${name}`).join(", ")} ${referenced.length === 1 ? "is not an environment variable" : "are not environment variables"} you can use here. Check workspace info for integrations to see which exist and where each may be sent.` };
  }
  const usableNames = new Set(usable.map((variable) => variable.name));
  const host = target.url.hostname;
  const misplaced = usable.find((variable) => variable.allowedHost !== host);
  if (misplaced !== undefined) {
    return { ok: false, message: `${misplaced.name} may only be sent to ${misplaced.allowedHost}, not ${host}. An admin can change that in Settings, Environment.` };
  }

  const placements: string[] = [];
  const uses = new Map<string, number>();
  const use = (name: string, where: string) => {
    uses.set(name, (uses.get(name) ?? 0) + 1);
    placements.push(`${name} in ${where}`);
  };
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
      return { ok: false, message: `the ${name} header cannot be set on this request.` };
    }
    for (const variable of namesIn(value).filter((candidate) => usableNames.has(candidate))) use(variable, `the ${name} header`);
  }
  const pathNamed = namesIn(readablePath(target.url.pathname)).find((name) => usableNames.has(name));
  if (pathNamed !== undefined) {
    return { ok: false, message: `${pathNamed} cannot go in the URL path. Put it in a header, or as the whole value of one query parameter.` };
  }
  for (const [parameter, value] of target.url.searchParams) {
    if (namesIn(parameter).some((name) => usableNames.has(name))) {
      return { ok: false, message: "a query parameter's name cannot be a variable." };
    }
    const named = namesIn(value).filter((name) => usableNames.has(name));
    if (named.length === 0) continue;
    const whole = WHOLE_REFERENCE.exec(value);
    if (whole === null) {
      return { ok: false, message: `${named[0]} must be the whole value of the ${parameter} query parameter, like ${parameter}=$${named[0]}.` };
    }
    use(named[0], `the ${parameter} query parameter`);
  }
  if (request.body !== undefined) {
    const inBody = namesIn(request.body).find((name) => usableNames.has(name));
    if (inBody !== undefined) {
      return { ok: false, message: `${inBody} cannot go in the request body, where the service could store or show it. Put it in a header.` };
    }
  }
  const repeated = [...uses].find(([, count]) => count > 1);
  if (repeated !== undefined) {
    return { ok: false, message: `${repeated[0]} can be placed only once in a request.` };
  }

  const method = envRequestMethod(request);
  const body = request.body !== undefined && request.body.length > 0 && envRequestIsWrite(request)
    ? ` and a ${request.body.length.toLocaleString("en-US")}-character body`
    : "";
  return {
    ok: true,
    host,
    method,
    variables: usable.map((variable) => variable.name),
    summary: `send a ${method} request to ${cardAddress(target.url)} with ${placements.join(", ")}${body}`
  };
}

export type EnvRequestResult =
  | { ok: true; status: number; contentType: string; body: unknown; variables: string[] }
  /** `uncertain` when the request may have reached the service before it failed. */
  | { ok: false; message: string; uncertain?: boolean };

export interface EnvRequestDependencies {
  open?: typeof openEnvVariablesForRequest;
  send?: typeof keyedApiRequest;
  /** Checks the destination is a public HTTPS address before anything is sent. */
  checkAddress?: (url: string) => Promise<unknown>;
  signal?: AbortSignal;
}

/** Plans, attaches, sends and scrubs one request. Nothing it returns can hold a value. */
export async function sendEnvRequest(
  scope: EnvVariableRuntimeScope,
  request: EnvRequest,
  dependencies: EnvRequestDependencies = {}
): Promise<EnvRequestResult> {
  const plan = await planEnvRequest(scope, request);
  if (!plan.ok) return plan;
  const opened = await (dependencies.open ?? openEnvVariablesForRequest)(scope, plan.variables);
  // Checked again on the opened rows: the list can change between plan and send.
  if (opened.length !== plan.variables.length || opened.some((variable) => variable.allowedHost !== plan.host)) {
    return { ok: false, message: "the environment variables changed while this request was being prepared. Try again." };
  }
  const values = new Map(opened.map((variable) => [variable.name, variable.value]));
  const { scrub, holds } = secretMatcher(secretForms([...values.values()]));

  const url = new URL(substitute(request.url, values, encodeURIComponent));
  // A value cannot move the request: the host is the one that was checked.
  if (url.hostname !== plan.host || url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") {
    return { ok: false, message: "a variable's value changed where the request would go, so it was not sent." };
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    const filled = substitute(value, values);
    if (/[\r\n]/.test(filled)) return { ok: false, message: `the ${name} header would contain a line break, so the request was not sent.` };
    headers[name] = filled;
  }
  const carriesBody = plan.method !== "GET" && plan.method !== "HEAD";

  // A refusal of the address itself happens before any byte is sent.
  try {
    await (dependencies.checkAddress ?? assertPublicHttpsUrl)(url.toString());
  } catch (cause) {
    const reason = cause instanceof Error ? scrub(cause.message) : "the address was refused.";
    return { ok: false, message: `the request to ${plan.host} was not sent: ${reason}` };
  }
  let response: Awaited<ReturnType<typeof keyedApiRequest>>;
  try {
    response = await (dependencies.send ?? keyedApiRequest)(url.toString(), {
      method: plan.method,
      headers,
      ...(carriesBody && request.body !== undefined ? { body: request.body } : {}),
      maxBodyBytes: MAX_RESPONSE_BYTES,
      timeoutMs: MCP_CALL_TIMEOUT_MS,
      signal: dependencies.signal
    });
  } catch (cause) {
    const reason = cause instanceof Error ? scrub(cause.message) : "the connection failed.";
    return { ok: false, uncertain: true, message: `the request to ${plan.host} could not be completed: ${reason}` };
  }

  const contentType = scrub(response.contentType);
  const truncate = (text: string) => text.length > MAX_RESPONSE_TEXT ? `${text.slice(0, MAX_RESPONSE_TEXT)}\n[truncated]` : text;
  let body: unknown;
  if (contentType.includes("json") && response.body.length > 0) {
    try {
      body = scrubParsed(JSON.parse(response.body), scrub);
    } catch {
      body = undefined;
    }
  }
  if (body === undefined) {
    body = truncate(scrub(response.body));
  } else {
    // An oversized answer is cut from its scrubbed parsed form, never from
    // the original text, whose escapes the scrub cannot see.
    const parsedText = JSON.stringify(body);
    if (parsedText.length > MAX_RESPONSE_TEXT) body = truncate(parsedText);
  }
  // Last check, on exactly what would be returned, with the markers taken out
  // so a value that happens to be part of one cannot trip it. Anything that
  // still holds a value is withheld rather than shown in another form.
  const shown = (typeof body === "string" ? body : JSON.stringify(body)).split(REDACTED).join("");
  if (holds(shown)) {
    body = "[withheld: the answer contained an environment variable's value]";
  }
  return { ok: true, status: response.status, contentType, body, variables: plan.variables };
}

/** How long a card's words are kept; an approval is answered within minutes. */
const APPROVAL_RECORD_TTL = "1 day";

/**
 * Records what a write is waiting on a person for, so the card can say it in
 * words. Keyed to the member who asked, like an executor park: only they can
 * read it, and only they can answer it.
 */
export async function recordEnvRequestApproval(
  orgId: string,
  memberId: string,
  sessionId: string,
  callId: string,
  plan: Extract<EnvRequestPlan, { ok: true }>
): Promise<void> {
  await query(
    `DELETE FROM env_variable_request_approvals WHERE org_id = $1 AND created_at < now() - $2::interval`,
    [orgId, APPROVAL_RECORD_TTL]
  );
  await query(
    `INSERT INTO env_variable_request_approvals (org_id, member_id, session_id, call_id, method, host, path, variables, summary)
     VALUES ($1, $2, $3, $4, $5, $6, '', $7, $8)
     ON CONFLICT (org_id, session_id, call_id) DO UPDATE SET member_id = EXCLUDED.member_id, method = EXCLUDED.method,
       host = EXCLUDED.host, variables = EXCLUDED.variables, summary = EXCLUDED.summary, created_at = now()`,
    [orgId, memberId, sessionId, callId, plan.method, plan.host, plan.variables, plan.summary]
  );
}

/** The member a waiting write belongs to, or null when there is none. */
/**
 * Binds the send of one approved write to the tool call that asked for it. The
 * approval row is written for that exact call, so it doubles as the record: a
 * retry of the same call after a crash finds it claimed and never sends the
 * change again. `untracked` means no approval row exists, so nothing may be sent.
 */
export async function claimEnvRequestSend(orgId: string, sessionId: string, callId: string): Promise<"claimed" | "already_claimed" | "untracked"> {
  const claimed = await query<{ call_id: string }>(
    `UPDATE env_variable_request_approvals SET send_state = 'sending'
      WHERE org_id = $1 AND session_id = $2 AND call_id = $3 AND send_state = '' AND created_at >= now() - $4::interval
      RETURNING call_id`,
    [orgId, sessionId, callId, APPROVAL_RECORD_TTL]
  );
  if (claimed.length > 0) return "claimed";
  const [existing] = await query<{ send_state: string }>(
    `SELECT send_state FROM env_variable_request_approvals WHERE org_id = $1 AND session_id = $2 AND call_id = $3`,
    [orgId, sessionId, callId]
  );
  return existing === undefined ? "untracked" : "already_claimed";
}

/**
 * Records how a claimed send ended. A request that was refused before anything
 * left is released so the call may be tried again. One that went out, or may
 * have, stays claimed.
 */
export async function settleEnvRequestSend(orgId: string, sessionId: string, callId: string, left: boolean): Promise<void> {
  await query(
    `UPDATE env_variable_request_approvals SET send_state = $4 WHERE org_id = $1 AND session_id = $2 AND call_id = $3`,
    [orgId, sessionId, callId, left ? "sent" : ""]
  );
}

export async function envRequestApprovalMember(orgId: string, sessionId: string, callId: string): Promise<string | null> {
  const [row] = await query<{ member_id: string }>(
    `SELECT member_id FROM env_variable_request_approvals
      WHERE org_id = $1 AND session_id = $2 AND call_id = $3 AND created_at >= now() - $4::interval`,
    [orgId, sessionId, callId, APPROVAL_RECORD_TTL]
  );
  return row === undefined || row.member_id === "" ? null : row.member_id;
}

/** The card's words for the asking member's own waiting write, or null. */
export async function envRequestApprovalIntent(
  orgId: string,
  memberId: string,
  sessionId: string,
  callId: string
): Promise<ApprovalIntent | null> {
  const [row] = await query<{ host: string; summary: string }>(
    `SELECT host, summary FROM env_variable_request_approvals
      WHERE org_id = $1 AND member_id = $2 AND session_id = $3 AND call_id = $4 AND created_at >= now() - $5::interval`,
    [orgId, memberId, sessionId, callId, APPROVAL_RECORD_TTL]
  );
  if (row === undefined || row.summary === "") return null;
  return { kind: "variable_request", service: row.host, slug: row.host, account: null, action: row.summary, pattern: null };
}
