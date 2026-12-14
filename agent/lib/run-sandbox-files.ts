import { createHash } from "node:crypto";
import { posix } from "node:path";

/**
 * A fixed operation argument of exactly `{ "$sandboxFile": "<path>" }` is
 * replaced by that sandbox file's text when the connector is called.
 * The model wrote the file already, so it does not type the contents a second
 * time, and the text never enters Eve history. Durable identity (replay keys,
 * approval rows, blocked write fingerprints) stays on the reference the model
 * sent.
 *
 * Until the connector call, each reference travels as a short placeholder
 * bound to the file's SHA-256 and size (`sandboxFilePlaceholder`). The parked
 * invocation, its approval request and the approval card hold only that, so
 * the size of a file never decides whether a write can be approved. The text
 * is put in place by `expand`, which the invocation boundary hands to the
 * executor for the connector call alone. An approved placeholder can only ever
 * become the exact bytes it names.
 *
 * The file is read through `readFile`, which on a session computer hides the
 * value of any workspace variable a command there was given, because the
 * text goes to a connector and may come back to the model in its result.
 */
export const SANDBOX_FILE_KEY = "$sandboxFile";
export const SANDBOX_FILE_BYTE_LIMIT = 1024 * 1024;
export const SANDBOX_FILES_TOTAL_BYTE_LIMIT = 5 * 1024 * 1024;
export const SANDBOX_FILE_REFERENCE_LIMIT = 20;

export interface SandboxFileReader {
  readFile(options: { path: string }): PromiseLike<ReadableStream<Uint8Array> | null>;
  resolvePath?(path: string): string;
}

async function readBytes(sandbox: SandboxFileReader, path: string): Promise<Uint8Array | null> {
  const stream = await sandbox.readFile({ path });
  return stream === null ? null : new Uint8Array(await new Response(stream).arrayBuffer());
}

export type SandboxFileResolution =
  | {
      readonly ok: true;
      /** The arguments with each reference replaced by its placeholder. */
      readonly arguments: Record<string, unknown>;
      /** Replaces this resolution's placeholders with their text. */
      readonly expand: SandboxFileExpansion;
    }
  | { readonly ok: false; readonly message: string };

/**
 * Replaces each placeholder it knows with its file text. A placeholder it does
 * not know is refused with `SandboxFilePlaceholderUnknown`, never sent as text.
 * Values without a placeholder are returned as the same object, uncopied.
 * `check` applies the same refusal without building the expanded value.
 */
export interface SandboxFileExpansion {
  (value: unknown): unknown;
  readonly check: (value: unknown) => void;
}

const PLACEHOLDER_PREFIX = "puffle-sandbox-file:v1:";
// Only the exact shape sandboxFilePlaceholder writes counts as a placeholder,
// so ordinary text that merely mentions the prefix is sent unchanged.
const PLACEHOLDER_SHAPE = /^puffle-sandbox-file:v1:sha256=[0-9a-f]{64};bytes=\d+;path=/;

/** The compact stand-in for one sandbox file, bound to its exact bytes. */
export function sandboxFilePlaceholder(path: string, bytes: Uint8Array): string {
  const digest = createHash("sha256").update(bytes).digest("hex");
  // Matched as a whole string, never parsed, so the path stays readable on the card.
  return `${PLACEHOLDER_PREFIX}sha256=${digest};bytes=${bytes.byteLength};path=${path}`;
}

export class SandboxFilePlaceholderUnknown extends Error {
  constructor() {
    super("An argument is a sandbox file placeholder this operation did not read, either because the file changed after it was approved or because the placeholder was copied from earlier output. Nothing was sent. Pass the file as { \"$sandboxFile\": \"<path>\" } and run the operation again.");
  }
}

/** One pass: the same reference back when nothing changed, a copy only along changed paths. */
function expandWith(value: unknown, texts: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    if (!value.startsWith(PLACEHOLDER_PREFIX) || !PLACEHOLDER_SHAPE.test(value)) return value;
    const text = texts.get(value);
    if (text === undefined) throw new SandboxFilePlaceholderUnknown();
    return text;
  }
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const item = expandWith(value[index], texts);
      if (item !== value[index]) (copy ??= value.slice())[index] = item;
    }
    return copy ?? value;
  }
  if (value !== null && typeof value === "object") {
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
      const expanded = expandWith(item, texts);
      if (expanded !== item) (copy ??= { ...value as Record<string, unknown> })[key] = expanded;
    }
    return copy ?? value;
  }
  return value;
}

function checkWith(value: unknown, texts: ReadonlyMap<string, string>): void {
  if (typeof value === "string") {
    if (value.startsWith(PLACEHOLDER_PREFIX) && PLACEHOLDER_SHAPE.test(value) && !texts.has(value)) throw new SandboxFilePlaceholderUnknown();
    return;
  }
  if (Array.isArray(value)) { for (const item of value) checkWith(item, texts); return; }
  if (value !== null && typeof value === "object") for (const item of Object.values(value)) checkWith(item, texts);
}

/** An expansion over a set of placeholders. With none, it refuses every placeholder. */
export function sandboxFileExpansion(texts: ReadonlyMap<string, string> = new Map()): SandboxFileExpansion {
  return Object.assign((value: unknown) => expandWith(value, texts), { check: (value: unknown) => checkWith(value, texts) });
}

/** The arguments resolver a caller passes when it can open this session's sandbox. */
export type SandboxFileArgumentsResolver = (args: Record<string, unknown>) => Promise<SandboxFileResolution>;

function referencedPath(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== SANDBOX_FILE_KEY) return null;
  const path = (value as Record<string, unknown>)[SANDBOX_FILE_KEY];
  return typeof path === "string" ? path : null;
}

function collect(value: unknown, paths: string[]): void {
  const path = referencedPath(value);
  if (path !== null) { paths.push(path); return; }
  if (Array.isArray(value)) { for (const item of value) collect(item, paths); return; }
  if (value !== null && typeof value === "object") for (const item of Object.values(value)) collect(item, paths);
}

/** Every sandbox file path the arguments reference, in order, with repeats. */
export function sandboxFileReferences(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  collect(args, paths);
  return paths;
}

function substitute(value: unknown, placeholders: ReadonlyMap<string, string>): unknown {
  const path = referencedPath(value);
  if (path !== null) return placeholders.get(path);
  if (Array.isArray(value)) return value.map(item => substitute(item, placeholders));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, placeholders)]));
  }
  return value;
}

/**
 * Reads each referenced file as UTF-8 text and returns arguments with a
 * placeholder in place of each reference, plus the expansion that puts the
 * text there for the connector call.
 */
export async function resolveSandboxFileArguments(
  args: Record<string, unknown>,
  openSandbox: () => Promise<SandboxFileReader>
): Promise<SandboxFileResolution> {
  // Every reference inserts a full copy, so the limits count references, not
  // distinct paths; each distinct path is still read once.
  const references = sandboxFileReferences(args);
  const paths = [...new Set(references)];
  if (references.length === 0) return { ok: true, arguments: args, expand: sandboxFileExpansion() };
  if (references.length > SANDBOX_FILE_REFERENCE_LIMIT) {
    return { ok: false, message: `The arguments reference sandbox files ${references.length} times. The limit is ${SANDBOX_FILE_REFERENCE_LIMIT}.` };
  }
  if (paths.some(path => path.length === 0 || path.length > 1000 || path.includes("\0"))) {
    return { ok: false, message: "A sandbox file path must be 1 to 1000 characters without NUL." };
  }
  let sandbox: SandboxFileReader;
  try {
    sandbox = await openSandbox();
  } catch {
    return { ok: false, message: "The sandbox could not be opened to read the referenced files." };
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const placeholders = new Map<string, string>();
  const texts = new Map<string, string>();
  const copies = new Map<string, number>();
  for (const path of references) copies.set(path, (copies.get(path) ?? 0) + 1);
  let total = 0;
  for (const path of paths) {
    let bytes: Uint8Array | null;
    try {
      const rooted = path.startsWith("/") || path === "~" || path.startsWith("~/") ? path : posix.resolve("/workspace", path);
      bytes = await readBytes(sandbox, sandbox.resolvePath?.(rooted) ?? rooted);
    } catch {
      bytes = null;
    }
    if (bytes === null) return { ok: false, message: `There is no readable sandbox file at ${path}.` };
    if (bytes.byteLength > SANDBOX_FILE_BYTE_LIMIT) {
      return { ok: false, message: `Sandbox file ${path} is ${bytes.byteLength} bytes. The limit is ${SANDBOX_FILE_BYTE_LIMIT} bytes per file.` };
    }
    total += bytes.byteLength * copies.get(path)!;
    if (total > SANDBOX_FILES_TOTAL_BYTE_LIMIT) {
      return { ok: false, message: `The referenced sandbox files exceed ${SANDBOX_FILES_TOTAL_BYTE_LIMIT} bytes together.` };
    }
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      return { ok: false, message: `Sandbox file ${path} is not UTF-8 text.` };
    }
    const placeholder = sandboxFilePlaceholder(path, bytes);
    placeholders.set(path, placeholder);
    texts.set(placeholder, text);
  }
  return { ok: true, arguments: substitute(args, placeholders) as Record<string, unknown>, expand: sandboxFileExpansion(texts) };
}
