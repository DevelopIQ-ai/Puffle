import { redactSensitiveText } from "@puffle/memory/sensitive-material";
import { namesACredential } from "./executor-sensitive-fields.ts";

/**
 * What a call waiting on a person is about, with nothing of the machinery in it.
 *
 * The console asks for one of these to draw its card and slack will ask for the
 * same one to post its message, so this type is the whole contract between a
 * parked call and whoever has to describe it. Nothing here is a decision: the
 * rule an "always allow" would write is named, and writing it stays behind the
 * executor seam where the org's own policies live.
 */
export interface ApprovalIntent {
  /**
   * Connection setup cards use service-level wording instead of a tool act.
   * A variable request is a write sent with environment variables, whose
   * action already says the whole of it.
   */
  kind?: "connection" | "variable_request";
  /** The service in its own name: "Linear", "Granola". */
  service: string;
  slug: string;
  /** The account the call would use, when the service told us its name. */
  account: string | null;
  /** The act in a reader's words: "create issues". */
  action: string;
  /** Exact connector tool, without credentials or call arguments. */
  tool?: string;
  /** Original public connection address, for the existing secure sign-in flow. */
  reconnect?: { service: string; accountId: string; scope: "personal" | "workspace" };
  scope?: "personal" | "workspace";
  /** The rule an "always allow" writes, or null when this call cannot become one. */
  pattern: string | null;
  /** The durable backend deadline for the paused execution behind this card. */
  expiresAt?: number;
  renewable?: boolean;
  /** `closed`: the wait behind the card was ended, so nothing can run from it. */
  requestState?: "pending" | "expired" | "declined" | "continuing" | "closed";
  /**
   * What the paused call would send, bounded by `approvalInputPreview`, so the
   * person approving sees the recipient and text rather than only the model's
   * description of them. Only the card shows it, to someone allowed to answer it.
   */
  preview?: ApprovalPreviewField[];
  /** Bounded adaptive detail rows for the current approval card. */
  details?: readonly ApprovalDetail[];
}

export interface ApprovalPreviewField {
  label: string;
  value: string;
  /** The value was longer than the preview keeps; the card says it shows only the start. */
  truncated?: true;
}

const PREVIEW_FIELDS = 8;
/** Long enough for a whole email body or issue description; the card folds anything past its first lines. */
const PREVIEW_CHARS = 4000;
const PREVIEW_DEPTH = 2;
/** Retain the existing broad matches, including plural credential names. */
const CREDENTIAL_NAME = /(?:token|secret|password|passwd|passphrase|api[_-]?key|authorization|cookie|credential|private[_-]?key|signature)/iu;
/** Addressing the executor fills in, not anything the call sends. */
const MACHINERY_NAME = /^(?:account_?id|connection|connection_?id|profile|profile_?id|idempotency[_-]?key)$/iu;
const TARGET_KEY = /^(?:issue|ticket|record|project|resource|document|page|task)[_-]?key$/iu;

/**
 * The scalar arguments of a paused call, in order, as label and text.
 *
 * Nested objects are flattened two levels deep ("body subject"), lists of
 * scalars are joined, a `$sandboxFile` reference shows its path, and anything
 * longer than 4,000 characters is cut. At most eight fields are kept, and the
 * rest is counted in a last "More" field so nothing is silently left out.
 */
export function approvalInputPreview(input: unknown): ApprovalPreviewField[] {
  const fields: ApprovalPreviewField[] = [];
  let hidden = 0;
  const push = (path: readonly string[], value: string) => {
    // Executor v2 may wrap a tool's arguments as `input`; the wrapper is not a field.
    const named = path.length > 1 && path[0] === "input" ? path.slice(1) : path;
    const field = safePreviewField({ label: named.map(previewWords).join(" "), value });
    if (field === undefined) return;
    if (fields.length >= PREVIEW_FIELDS) { hidden++; return; }
    fields.push(field);
  };
  const visit = (value: unknown, path: readonly string[], depth: number): void => {
    const name = path.at(-1) ?? "";
    if (CREDENTIAL_NAME.test(name) || (!TARGET_KEY.test(name) && namesACredential(name)) || redactSensitiveText(name, true) !== name
      || MACHINERY_NAME.test(name) || value === null || value === undefined) return;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return push(path, String(value));
    if (Array.isArray(value)) {
      if (value.every(item => ["string", "number", "boolean"].includes(typeof item))) return push(path, value.join(", "));
      return push(path, `${value.length} item${value.length === 1 ? "" : "s"}`);
    }
    if (typeof value !== "object") return;
    const file = (value as Record<string, unknown>).$sandboxFile;
    if (typeof file === "string") return push(path, `contents of ${file}`);
    if (depth >= PREVIEW_DEPTH) return push(path, "(nested details)");
    for (const [key, inner] of Object.entries(value)) visit(inner, [...path, key], depth + 1);
  };
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) visit(value, [key], 0);
  }
  if (hidden > 0) fields.push({ label: "More", value: `${hidden} more field${hidden === 1 ? "" : "s"} not shown` });
  return fields;
}

function previewWords(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").toLowerCase().trim();
}

/** Scrub before cutting text, so a cut cannot retain the prefix of a credential. */
function safePreviewField(field: ApprovalPreviewField): ApprovalPreviewField | undefined {
  // Labels join a path as words. Keep identifier exceptions such as "body primary key".
  const words = field.label.split(/\s+/u);
  const credential = words.some((word, index) => {
    if (word === "key" && index > 0 && !namesACredential(words[index - 1] + word)) return false;
    if (word === "key" && index > 0 && TARGET_KEY.test(words[index - 1] + word)) return false;
    return namesACredential(word);
  });
  if (CREDENTIAL_NAME.test(field.label) || credential || redactSensitiveText(field.label, true) !== field.label) return undefined;
  // Keep the text's own lines, so a body reads the way it would be sent.
  const text = redactSensitiveText(field.value, true).replace(/[^\S\n]+/gu, " ")
    .replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
  if (text === "") return undefined;
  return { label: field.label,
    value: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : text,
    ...(field.truncated === true || text.length > PREVIEW_CHARS ? { truncated: true as const } : {}) };
}

/** Recheck stored display data too, including previews saved before scrubbing was added. */
export function storedApprovalPreview(value: unknown): ApprovalPreviewField[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const fields = value.filter((field): field is ApprovalPreviewField => typeof field === "object" && field !== null
    && typeof (field as ApprovalPreviewField).label === "string" && typeof (field as ApprovalPreviewField).value === "string");
  if (fields.length !== value.length) return undefined;
  const safe = fields.slice(0, PREVIEW_FIELDS + 1).flatMap(field => {
    const preview = safePreviewField(field);
    return preview === undefined ? [] : [preview];
  });
  return safe.length > 0 ? safe : undefined;
}

export interface ApprovalDetail {
  label: string;
  value: string;
  /** Shown as a quoted block with its line breaks kept, such as a message body. */
  block?: boolean;
  /** The exact text a person will receive, shown as the message they will see. */
  message?: boolean;
}

const MAX_DETAIL_ROWS = 12;
const MAX_DETAIL_CHARS = 1200;
/** A message is shown whole, up to WhatsApp's own 4,000 character limit. */
const MAX_MESSAGE_CHARS = 4000;
const MAX_LABEL_CHARS = 60;
const HIDDEN_ARGUMENT = CREDENTIAL_NAME;

function clipped(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
}

/** One bounded detail row, or null when there is nothing to show. */
export function approvalDetail(label: string, value: string, block = false, max = MAX_DETAIL_CHARS): ApprovalDetail | null {
  const safeLabel = safePreviewField({ label: label.trim(), value: "preview" });
  if (safeLabel === undefined || value.trim() === "") return null;
  let text: string;
  try {
    const parsed: unknown = JSON.parse(value);
    text = parsed !== null && typeof parsed === "object"
      ? JSON.stringify(withoutHidden(parsed), null, 2) : redactSensitiveText(value, true).trim();
  } catch { text = redactSensitiveText(value, true).trim(); }
  return { label: clipped(safeLabel.label, MAX_LABEL_CHARS), value: clipped(text, max), ...(block ? { block: true } : {}) };
}

/** The text a person will receive, such as a chat message. */
export function approvalMessage(label: string, value: string): ApprovalDetail | null {
  const row = approvalDetail(label, value, true, MAX_MESSAGE_CHARS);
  return row === null ? null : { ...row, message: true };
}

const MESSAGE_ARGUMENT = /^(?:text|message)$/iu;

function argumentLabel(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[_-]+/gu, " ").trim().toLocaleLowerCase();
  return words === "" ? key : `${words.slice(0, 1).toLocaleUpperCase()}${words.slice(1)}`;
}

function argumentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null || value === undefined) return "";
  if (Array.isArray(value) && value.every((item) => ["string", "number", "boolean"].includes(typeof item))) return value.join(", ");
  if (typeof value === "object" && typeof (value as { $sandboxFile?: unknown }).$sandboxFile === "string") {
    return `the file ${(value as { $sandboxFile: string }).$sandboxFile}`;
  }
  return JSON.stringify(withoutHidden(value), null, 2) ?? "";
}

/** A copy with credential-like keys removed at every depth, so a nested key never reaches the card. */
function withoutHidden(value: unknown): unknown {
  if (typeof value === "string") return redactSensitiveText(value, true);
  if (Array.isArray(value)) return value.map(withoutHidden);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key, inner]) => !HIDDEN_ARGUMENT.test(key) && ((key.toLowerCase() === "auth" && inner !== null && typeof inner === "object")
      || safePreviewField({ label: argumentLabel(key), value: "preview" }) !== undefined))
    .map(([key, inner]) => [key, withoutHidden(inner)]));
}

/**
 * The arguments of one fixed operation, one row each, so the card says what
 * the call is about to send. A credential-like argument is never shown.
 */
export function approvalArgumentDetails(args: unknown): ApprovalDetail[] {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return [];
  const rows: ApprovalDetail[] = [];
  const entries = Object.entries(args as Record<string, unknown>);
  // A plain text or message argument with no subject is a chat message, so the card shows it as one.
  const chat = !entries.some(([key]) => /^subject$/iu.test(key));
  for (const [key, value] of entries) {
    if (HIDDEN_ARGUMENT.test(key)) continue;
    const text = argumentText(value);
    const row = chat && typeof value === "string" && MESSAGE_ARGUMENT.test(key)
      ? approvalMessage(argumentLabel(key), text)
      : approvalDetail(argumentLabel(key), text, text.includes("\n") || text.length > 80);
    if (row !== null) rows.push(row);
    if (rows.length === MAX_DETAIL_ROWS) break;
  }
  const hidden = entries.length - rows.length;
  if (rows.length === MAX_DETAIL_ROWS && hidden > 0) rows.push({ label: "More", value: `${hidden} more ${hidden === 1 ? "field" : "fields"} not shown` });
  return rows;
}

/** Display labels for recognized reads, never raw arguments or authorization. */
export function approvalActionLabel(call: string | null, args: unknown): string | null {
  if (call === null || !/^github\.(?:org|user)\.[A-Za-z0-9_-]+\.search_repositories$/u.test(call)
    || args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const query = (args as { query?: unknown }).query;
  if (query === "is:private") return "search accessible private repositories";
  if (typeof query !== "string") return null;
  const account = /^(user|org):([A-Za-z0-9][A-Za-z0-9-]{0,38})$/u.exec(query);
  if (account === null) return null;
  return account[1] === "user" ? `search repositories owned by ${account[2]}` : `search repositories in ${account[2]}`;
}
