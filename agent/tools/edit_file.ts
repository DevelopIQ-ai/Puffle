import { defineTool, toolOutput } from "eve/tools";
import { readFile } from "eve/tools/read_file";
import { z } from "zod";

const editSchema = z.object({
  oldText: z.string().min(1).describe("Exact text from the current file. It must occur exactly once."),
  newText: z.string().describe("Exact replacement text.")
});

const inputSchema = z.object({
  path: z.string().min(1).max(1000).describe("Path to an existing sandbox file. A relative path resolves from /workspace."),
  edits: z.array(editSchema).min(1).max(50).describe(
    "Replacements matched against the original file, not one after another. Edits must not overlap; merge nearby changes into one edit."
  )
});

export type ExactEdit = z.infer<typeof editSchema>;

/** `lines` is each edit's first line in the original file, in input order, so the chat can number its diff. */
type EditResult = { ok: true; path: string; replacements: number; lines?: number[] } | { ok: false; reason: string };

/** Applies every edit against the original text, or explains the first edit that cannot apply. */
export function applyExactEdits(text: string, edits: readonly ExactEdit[]): { ok: true; text: string; lines: number[] } | { ok: false; reason: string } {
  const spans: Array<{ index: number; start: number; end: number; newText: string }> = [];
  for (const [index, edit] of edits.entries()) {
    const start = text.indexOf(edit.oldText);
    if (start === -1) return { ok: false, reason: `edits[${index}].oldText was not found. Read the file again and copy the text exactly.` };
    if (text.indexOf(edit.oldText, start + 1) !== -1) {
      return { ok: false, reason: `edits[${index}].oldText occurs more than once. Include more surrounding text to make it unique.` };
    }
    spans.push({ index, start, end: start + edit.oldText.length, newText: edit.newText });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.start < spans[i - 1]!.end) {
      return { ok: false, reason: `edits[${spans[i - 1]!.index}] and edits[${spans[i]!.index}] overlap. Merge them into one edit.` };
    }
  }
  const lines = edits.map((_edit, index) => {
    const start = spans.find(span => span.index === index)!.start;
    return text.slice(0, start).split("\n").length;
  });
  return { ok: true, text: spans.reduceRight((result, span) => result.slice(0, span.start) + span.newText + result.slice(span.end), text), lines };
}

/** Text that writes back to the same bytes, or null. Lossy decoding would rewrite characters outside the edits. */
export function decodeLosslessly(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export default defineTool({
  description:
    "Change part of an existing sandbox file by exact text replacement. Use this instead of rewriting a whole file with write_file or editing it through bash. Copy each oldText from the file's current contents, with enough surrounding lines to occur only once. Nothing is written unless every edit applies. Use write_file to create a new file.",
  inputSchema,
  async execute(input, ctx): Promise<EditResult> {
    const sandbox = await ctx.getSandbox();
    const path = sandbox.resolvePath(input.path);
    const bytes = await sandbox.readBinaryFile({ path });
    if (bytes === null) return { ok: false, reason: `File not found: ${input.path}. Use write_file to create a new file.` };
    const current = decodeLosslessly(bytes);
    if (current === null) return { ok: false, reason: `${input.path} is binary or not UTF-8 text, so it cannot be edited without changing other bytes.` };
    const edited = applyExactEdits(current, input.edits);
    if (!edited.ok) return edited;
    await sandbox.writeTextFile({ path, content: edited.text });
    // The model knows the edited text, so a later write_file must not ask it to read the file first.
    await Promise.resolve().then(() => readFile.execute({ filePath: path, limit: 1 }, ctx)).catch(() => undefined);
    return { ok: true, path, replacements: input.edits.length, lines: edited.lines };
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`Nothing was changed: ${output.reason}`);
    return toolOutput.text(`Applied ${String(output.replacements)} edit${output.replacements === 1 ? "" : "s"} to ${output.path}.`);
  }
});
