/**
 * What a code step's card shows: a command with what it printed, or a file
 * change as numbered diff lines. Saved history keeps neither (raw tool data
 * stays in Eve), so a settled card reads its one call back from the session's
 * own stream when someone opens it.
 */

import { redactPrompt } from "../../../agent/lib/posthog-prompt-redaction.ts";
import { SessionExpiredError } from "./session-auth";
import { fetchSessionStream } from "./session-stream";
import { readNdjson, SubagentStreamReader } from "./subagent-activity";
import type { SessionToken } from "./eve-chat";

const MAX_OUTPUT_CHARS = 20_000;
const MAX_DIFF_LINES = 400;
const MAX_LCS_CELLS = 250_000;

export interface ToolCallDetails {
  input?: unknown;
  output?: unknown;
}

export interface CommandView {
  command: string;
  output: string;
  exitCode?: number;
  truncated: boolean;
  running: boolean;
  timedOut: boolean;
}

export interface DiffLine {
  kind: "context" | "added" | "removed" | "gap";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffView {
  path: string;
  lines: DiffLine[];
  added: number;
  removed: number;
  truncated: boolean;
  /** The tool's reason when it changed nothing, so a rejected edit never reads as applied. */
  failed?: string;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function redacted(value: string): string {
  return redactPrompt(value)?.text ?? "";
}

export function isShellTool(toolName: string): boolean {
  return toolName === "bash" || toolName === "shell";
}

export function isFileChangeTool(toolName: string): boolean {
  return toolName === "edit_file" || toolName === "write_file";
}

/** True when the part already carries what its card shows, as a live part does. */
export function hasCodeDetails(toolName: string, input: unknown, output: unknown): boolean {
  if (isShellTool(toolName)) {
    const result = recordOf(output);
    return typeof result?.stdout === "string" || typeof result?.stderr === "string";
  }
  if (toolName === "edit_file") return Array.isArray(recordOf(input)?.edits);
  if (toolName === "write_file") return typeof recordOf(input)?.content === "string";
  return false;
}

export function commandView(input: unknown, output: unknown): CommandView | undefined {
  const command = typeof recordOf(input)?.command === "string" ? redacted(recordOf(input)!.command as string).trim() : "";
  const result = recordOf(output);
  if (!command && result === undefined) return undefined;
  const stdout = typeof result?.stdout === "string" ? result.stdout : "";
  const stderr = typeof result?.stderr === "string" ? result.stderr : "";
  const printed = redacted([stdout.replace(/\n+$/u, ""), stderr.replace(/\n+$/u, "")].filter(Boolean).join("\n"));
  const exitCode = typeof result?.exitCode === "number" && Number.isInteger(result.exitCode) ? result.exitCode : undefined;
  return {
    command,
    output: printed.length > MAX_OUTPUT_CHARS ? printed.slice(-MAX_OUTPUT_CHARS) : printed,
    ...(exitCode === undefined ? {} : { exitCode }),
    truncated: result?.truncated === true || printed.length > MAX_OUTPUT_CHARS,
    running: result?.running === true,
    timedOut: result?.timedOut === true
  };
}

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** An edit's two sides as lines, keeping a newline only one side adds or removes. */
function splitFragments(oldText: string, newText: string): [string[], string[]] {
  const before = oldText.replace(/\r\n?/gu, "\n").split("\n");
  const after = newText.replace(/\r\n?/gu, "\n").split("\n");
  if (before.length > 1 && after.length > 1 && before.at(-1) === "" && after.at(-1) === "") {
    before.pop();
    after.pop();
  }
  return [before, after];
}

function lineDiff(before: readonly string[], after: readonly string[]): Array<{ kind: "context" | "added" | "removed"; text: string }> {
  if ((before.length + 1) * (after.length + 1) > MAX_LCS_CELLS) {
    return [...before.map(text => ({ kind: "removed" as const, text })), ...after.map(text => ({ kind: "added" as const, text }))];
  }
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i * width + j] = before[i] === after[j] ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const lines: Array<{ kind: "context" | "added" | "removed"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) { lines.push({ kind: "context", text: before[i]! }); i += 1; j += 1; }
    else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) { lines.push({ kind: "removed", text: before[i]! }); i += 1; }
    else { lines.push({ kind: "added", text: after[j]! }); j += 1; }
  }
  for (; i < before.length; i += 1) lines.push({ kind: "removed", text: before[i]! });
  for (; j < after.length; j += 1) lines.push({ kind: "added", text: after[j]! });
  return lines;
}

function finish(path: string, lines: DiffLine[]): DiffView {
  const shown = lines.slice(0, MAX_DIFF_LINES);
  return {
    path,
    lines: shown,
    added: lines.filter(line => line.kind === "added").length,
    removed: lines.filter(line => line.kind === "removed").length,
    truncated: lines.length > shown.length
  };
}

/**
 * An edit_file call's replacements as one diff. Each edit is numbered from
 * the line the tool found it on; an older result without those lines numbers
 * each edit from 1.
 */
export function diffView(toolName: string, input: unknown, output: unknown): DiffView | undefined {
  const args = recordOf(input);
  const result = recordOf(output);
  if (isFileChangeTool(toolName) && result?.ok === false) {
    const path = [result.path, args?.path, args?.filePath].find(value => typeof value === "string") as string | undefined;
    return { path: redacted(path ?? ""), lines: [], added: 0, removed: 0, truncated: false, failed: redacted(typeof result.reason === "string" ? result.reason : "The tool reported a failure.") };
  }
  if (toolName === "write_file") {
    const path = typeof args?.filePath === "string" ? args.filePath : typeof args?.path === "string" ? args.path : undefined;
    if (path === undefined || typeof args?.content !== "string") return undefined;
    return finish(redacted(path), splitLines(redacted(args.content)).map((text, index) => ({ kind: "added", text, newLine: index + 1 })));
  }
  if (toolName !== "edit_file" || !Array.isArray(args?.edits)) return undefined;
  const path = typeof result?.path === "string" ? result.path : typeof args.path === "string" ? args.path : "";
  const starts = Array.isArray(result?.lines) ? result.lines : [];
  const edits = args.edits.flatMap((value, index) => {
    const edit = recordOf(value);
    if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string") return [];
    const start = starts[index];
    return [{ oldText: edit.oldText, newText: edit.newText, start: typeof start === "number" && Number.isInteger(start) && start > 0 ? start : undefined }];
  });
  if (edits.length === 0) return undefined;
  const numbered = edits.every(edit => edit.start !== undefined);
  const ordered = numbered ? [...edits].sort((a, b) => a.start! - b.start!) : edits;
  const lines: DiffLine[] = [];
  let shift = 0;
  for (const [index, edit] of ordered.entries()) {
    const [before, after] = splitFragments(redacted(edit.oldText), redacted(edit.newText));
    let oldLine = edit.start ?? 1;
    let newLine = (edit.start ?? 1) + (numbered ? shift : 0);
    if (index > 0) lines.push({ kind: "gap", text: "" });
    for (const line of lineDiff(before, after)) {
      if (line.kind === "context") lines.push({ ...line, oldLine: oldLine++, newLine: newLine++ });
      else if (line.kind === "removed") lines.push({ ...line, oldLine: oldLine++ });
      else lines.push({ ...line, newLine: newLine++ });
    }
    shift += after.length - before.length;
  }
  return finish(redacted(path), lines);
}

/**
 * Where a call's details live. A call from a session the chat rolled over from
 * is qualified as `<session>/<call>` in the transcript, and only that session's
 * stream holds it.
 */
export function toolCallSource(sessionId: string, callId: string): { sessionId: string; callId: string } {
  const slash = callId.indexOf("/");
  return slash <= 0 || slash === callId.length - 1
    ? { sessionId, callId }
    : { sessionId: callId.slice(0, slash), callId: callId.slice(slash + 1) };
}

/** Reads the calls' recorded inputs and results back from the streams of the sessions they ran in. */
export async function findToolCallDetails(options: {
  sessionId: string;
  callIds: readonly string[];
  token: SessionToken;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<ReadonlyMap<string, ToolCallDetails>> {
  const bySession = new Map<string, Map<string, string>>();
  for (const id of new Set(options.callIds)) {
    const source = toolCallSource(options.sessionId, id);
    const calls = bySession.get(source.sessionId) ?? new Map<string, string>();
    calls.set(source.callId, id);
    bySession.set(source.sessionId, calls);
  }
  const found = new Map<string, ToolCallDetails>();
  for (const [sessionId, calls] of bySession) {
    for (const [callId, details] of await readToolCallDetails({ ...options, sessionId, callIds: [...calls.keys()] })) {
      found.set(calls.get(callId)!, details);
    }
  }
  return found;
}

async function readToolCallDetails(options: {
  sessionId: string;
  callIds: readonly string[];
  token: SessionToken;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<ReadonlyMap<string, ToolCallDetails>> {
  const wanted = new Set(options.callIds);
  const found = new Map<string, ToolCallDetails>();
  if (wanted.size === 0) return found;
  let response: Response;
  try {
    response = await fetchSessionStream(options.token, `/eve/v1/session/${encodeURIComponent(options.sessionId)}/stream?startIndex=0`, {
      headers: { accept: "application/x-ndjson" },
      signal: options.signal
    }, options.fetcher);
  } catch (cause) {
    if (cause instanceof SessionExpiredError) return found;
    throw cause;
  }
  if (!response.ok || response.body === null) return found;
  const done = new AbortController();
  const stop = () => done.abort();
  options.signal.addEventListener("abort", stop, { once: true });
  let settled = 0;
  try {
    await readNdjson(response.body, new SubagentStreamReader(), (event) => {
      const data = recordOf((event as { data?: unknown }).data);
      if (event.type === "actions.requested" && Array.isArray(data?.actions)) {
        for (const value of data.actions) {
          const action = recordOf(value);
          if (typeof action?.callId !== "string" || !wanted.has(action.callId)) continue;
          found.set(action.callId, { ...found.get(action.callId), input: action.input });
        }
      } else if (event.type === "action.result") {
        const result = recordOf(data?.result);
        if (typeof result?.callId !== "string" || !wanted.has(result.callId)) return;
        found.set(result.callId, { ...found.get(result.callId), output: result.output });
        settled += 1;
        if (settled >= wanted.size) done.abort();
      }
    }, () => undefined, done.signal);
  } catch (cause) {
    if (!done.signal.aborted) throw cause;
  } finally {
    options.signal.removeEventListener("abort", stop);
  }
  return found;
}
