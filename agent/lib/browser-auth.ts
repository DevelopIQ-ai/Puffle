/** Eve keeps this message when it projects a failed tool result without its output. */
export const BROWSER_SIGN_IN_REQUIRED_MESSAGE = "This website asks for sign-in. A saved login answers it, or the sign-in card in chat asks the person for the details, and you never see them. Do not ask for credentials in chat and do not type a password yourself.";

/** Transport facts only. Website authentication is interpreted by Puffle, not a DOM classifier. */
export const BROWSER_PAGE_ORIGIN_SCRIPT = `import json
observation = js(r"""({origin: location.origin, status: 'unknown'})""")
observation["targetId"] = current_tab()["targetId"]
print(json.dumps(observation))`;

export interface BrowserAuthObservation {
  origin: string;
  status: "required" | "signed_in" | "unknown";
  targetId?: string;
}

export function browserAuthObservation(result: { ok?: boolean; stdout?: string; stdoutTruncated?: boolean }): BrowserAuthObservation | null {
  if (!result.ok || result.stdoutTruncated || !result.stdout) return null;
  try {
    const value = JSON.parse(result.stdout.trim());
    const url = new URL(value.origin);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.origin !== value.origin
      || value.origin.length > 300 || !["required", "signed_in", "unknown"].includes(value.status)) return null;
    if (value.targetId !== undefined && (typeof value.targetId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(value.targetId))) return null;
    return { origin: url.origin, status: value.status, ...(value.targetId === undefined ? {} : { targetId: value.targetId }) };
  } catch { return null; }
}

export function browserSignInFailure(value: unknown): { origin?: string; outcomeUnknown: boolean } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { kind?: unknown; toolName?: unknown; output?: { code?: unknown; browserOrigin?: string; browserOutcomeUnknown?: boolean } };
  if (result.kind !== "tool-result" || result.toolName !== "browser" || !result.output
    || !["browser_sign_in_required", "waiting_for_sign_in", "authentication_required", "authorization_required", "cookie_expired", "session_expired"].includes(String(result.output.code))) return null;
  const observed = browserAuthObservation({ ok: true, stdout: JSON.stringify({ origin: result.output.browserOrigin, status: "required" }) });
  return { ...(observed ? { origin: observed.origin } : {}), outcomeUnknown: result.output.browserOutcomeUnknown === true };
}

/** A removal fence is a durable owner decision, not an expired login. Keep it
 *  separate so it never creates a website sign-in notice. */
export function browserLoginRemovedFailure(value: unknown): { outcomeUnknown: boolean } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { kind?: unknown; toolName?: unknown; output?: { code?: unknown; browserOutcomeUnknown?: unknown } };
  if (result.kind !== "tool-result" || result.toolName !== "browser" || result.output?.code !== "browser_login_removed") return null;
  return { outcomeUnknown: result.output.browserOutcomeUnknown === true };
}

/** A definite fresh-browser reuse failure contains no private site identity.
 * Keep uncertainty explicit because a preceding browser action may still need
 * a separate read-back before the owner can retry it. */
export function browserReuseUnsupportedFailure(value: unknown): { outcomeUnknown: boolean } | null {
  if (!value || typeof value !== "object") return null;
  const result = value as { kind?: unknown; toolName?: unknown; output?: { code?: unknown; browserOutcomeUnknown?: unknown } };
  if (result.kind !== "tool-result" || result.toolName !== "browser" || result.output?.code !== "browser_reuse_unsupported") return null;
  return { outcomeUnknown: result.output.browserOutcomeUnknown === true };
}

// Only literal arguments are safe here. Parentheses inside a quoted selector
// are data, while nested calls, interpolation and attribute access can execute
// code before an otherwise read-only helper receives its arguments.
const STRING_ARGUMENT = String.raw`[rRuU]?(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')`;
const LITERAL_ARGUMENT = String.raw`(?:${STRING_ARGUMENT}|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|True|False|None)`;
const ARGUMENT = String.raw`(?:[a-zA-Z_]\w*\s*=\s*)?${LITERAL_ARGUMENT}`;
const ARGUMENTS = String.raw`\(\s*(?:${ARGUMENT}(?:\s*,\s*${ARGUMENT})*\s*,?\s*)?\)`;
function observationLine(helpers: string): RegExp {
  const call = String.raw`(?:${helpers})\s*${ARGUMENTS}`;
  // Match the comment only after a complete call, so # inside strings stays data.
  return new RegExp(String.raw`^(?:${call}|print\s*\(\s*${call}\s*\))\s*(?:#.*)?$`, "u");
}
const READ_ONLY_LINE = observationLine("page_info|list_tabs|current_tab|wait|wait_for_load|wait_for_element|wait_for_network_idle|capture_screenshot|js_poll|js_clear|iframe_target");
const CLEANUP_LINE = observationLine("js_clear");
const STATE_READ_LINE = observationLine("page_info|list_tabs|current_tab|capture_screenshot|js_poll");
const PAGE_READ_LINE = observationLine("capture_screenshot");

/** True when any script line can change page or navigation state. Observation
 *  helpers (waits, tab/page listings, screenshots, named-job reads) never do;
 *  js_poll reads a named job through fixed harness code, so it stays read-only;
 *  js_clear deletes job records but cannot change website state, and navigation
 *  helpers are not read-only because a loaded URL can apply state. */
export function browserScriptMayWrite(script: string): boolean {
  return script.split(/\r\n?|\n/u).some(line => {
    const value = line.trim();
    return value.length > 0 && !value.startsWith("#") && !READ_ONLY_LINE.test(value);
  });
}

const LOCAL_ADDRESS = /\b(?:https?|wss?):\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?=[:/?#"'\s\\]|$)/iu;

/** True when a script names an address on the machine running it. The cloud
 *  browser is not the session computer, so such a page cannot be the app the
 *  model started there. */
export function browserScriptTargetsLocalAddress(script: string): boolean {
  return LOCAL_ADDRESS.test(withoutComments(script).replaceAll("\\/", "/"));
}

/** A Python script without its `#` comments. A `#` inside a string, including a
 *  triple-quoted one that spans lines, stays. */
function withoutComments(script: string): string {
  let kept = "";
  let quote: string | null = null;
  for (let index = 0; index < script.length; index++) {
    const char = script[index]!;
    if (quote !== null) {
      kept += char;
      if (char === "\\") kept += script[++index] ?? "";
      else if (script.startsWith(quote, index)) {
        kept += quote.slice(1);
        index += quote.length - 1;
        quote = null;
      } else if (quote.length === 1 && (char === "\n" || char === "\r")) quote = null;
    } else if (char === "\"" || char === "'") {
      quote = script.startsWith(char.repeat(3), index) ? char.repeat(3) : char;
      kept += quote;
      index += quote.length - 1;
    } else if (char === "#") {
      const lineEnd = script.slice(index).search(/[\r\n]/u);
      if (lineEnd === -1) break;
      index += lineEnd - 1;
    } else kept += char;
  }
  return kept;
}

/** True when a script can delete named-job records. js_clear never writes to
 *  the website, but it removes the job state a verification read must poll, so
 *  it is blocked while the write lock holds even though it is not a write. */
export function browserScriptErasesJobState(script: string): boolean {
  return script.split(/\r\n?|\n/u).some(line => CLEANUP_LINE.test(line.trim()));
}

/** True when every line is read-only and at least one line reads state: a
 *  page listing, a screenshot, or a named job's state. A script of only waits
 *  or binding cleanup proves nothing, so it cannot be verification evidence. */
export function browserScriptReadsState(script: string): boolean {
  return !browserScriptMayWrite(script)
    && script.split(/\r\n?|\n/u).some(line => STATE_READ_LINE.test(line.trim()));
}

/** Browser/page listings contain metadata. The desktop screenshot is an
 * actual page observation whose contents the model must interpret. */
export function browserScriptReadsPageState(script: string): boolean {
  return !browserScriptMayWrite(script) && script.split(/\r\n?|\n/u).some(line => PAGE_READ_LINE.test(line.trim()));
}

/** Compile Python without executing model code or calling page helpers. */
export function browserScriptCheckSource(script: string): string {
  const literal = JSON.stringify(script);
  return [
    "import json as _json",
    `_src = ${literal}`,
    "try:",
    "    compile(_src, '<agent-script>', 'exec')",
    "except SyntaxError as _e:",
    "    print(_json.dumps({'ok': False, 'error': 'script syntax: ' + str(_e)}))",
    "else:",
    "    print(_json.dumps({'ok': True}))"
  ].join("\n");
}

/** The validation answer, or null when the check itself could not run: a
 *  pre-flight outage must never block a script the harness could still run. */
export function browserScriptCheckError(result: { ok?: boolean; stdout?: string }): string | null {
  if (result.ok !== true || !result.stdout) return null;
  try {
    const value = JSON.parse(result.stdout.trim());
    if (value?.ok === true) return null;
    return typeof value?.error === "string" && value.error.trim().length > 0
      ? value.error.trim().slice(0, 500)
      : "the script is not valid";
  } catch {
    return null;
  }
}

/** The trusted compile-only script stopped in the CLI's existing-daemon guard. */
export function browserScriptCheckDaemonUnavailable(result: {
  ok?: boolean; code?: string; exitCode?: number | null; stdout?: string; stderr?: string;
}): boolean {
  return result.ok === false && result.code === "script_failed" && result.exitCode === 1
    && (result.stdout ?? "").trim() === ""
    && /^browser-harness: required daemon '[A-Za-z0-9_-]{1,64}' (?:is not running|is unhealthy: [^\r\n]+|failed its CDP health check)$/u.test((result.stderr ?? "").trim());
}

/** A successful observation-only browser call the final result may name as
 *  verification evidence for an uncertain earlier browser action. */
export function browserVerificationRead(value: unknown): { callId: string; connection: null } | null {
  const result = value as { kind?: unknown; toolName?: unknown; callId?: unknown; output?: { ok?: unknown; browserStateRead?: unknown } };
  if (!value || typeof value !== "object" || result.kind !== "tool-result" || result.toolName !== "browser"
    || result.output?.ok !== true || result.output.browserStateRead !== true
    || typeof result.callId !== "string" || !result.callId.trim()) return null;
  return { callId: result.callId, connection: null };
}

const BROWSER_NEVER_RAN_CODES = new Set([
  "script_invalid",
  "local_address_unreachable",
  "script_too_large",
  "invalid_screenshot_target",
  "connection_discovery_required",
  "harness_unavailable",
  "browser_unresponsive",
  "browser_recovery_required",
  "browser_write_blocked"
]);

/** Results where the model script provably never executed, so the pending
 *  write window can close without marking a write. */
export function browserScriptNeverRan(value: unknown): boolean {
  const result = value as { kind?: unknown; toolName?: unknown; output?: { ok?: unknown; code?: unknown } };
  if (!value || typeof value !== "object" || result.kind !== "tool-result" || result.toolName !== "browser") return false;
  return result.output?.ok === false && BROWSER_NEVER_RAN_CODES.has(String(result.output.code));
}

export function browserActionOutcomeUnknown(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const result = value as { kind?: unknown; toolName?: unknown; output?: { code?: unknown; ok?: unknown; browserOutcomeUnknown?: unknown } };
  return result.kind === "tool-result" && result.toolName === "browser" && result.output?.ok === false
    && (result.output.browserOutcomeUnknown === true
      || result.output.browserOutcomeUnknown !== false
        && ["outcome_unknown", "call_timeout", "script_failed"].includes(String(result.output.code)));
}
