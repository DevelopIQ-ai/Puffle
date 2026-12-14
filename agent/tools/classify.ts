import { defineDynamic, defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import {
  evaluateDecisions,
  decisionsConfigured,
  DECISION_MODEL,
  type DecisionAnswer,
  type DecisionQuestion,
  type DecisionResult
} from "../lib/decisions.ts";
import { classifyToolEnabled } from "../lib/classify-flag.ts";
import { requireOrgCaller } from "../lib/org.ts";

const questionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("boolean").describe("boolean: probability the answer is yes"),
    instructions: z.string().min(1).max(500),
    criteria: z.object({ true: z.string().max(300), false: z.string().max(300) }).optional()
  }),
  z.object({
    type: z.literal("choice").describe("choice: pick one named option; criteria maps option names to short descriptions, and null is allowed"),
    instructions: z.string().min(1).max(500),
    criteria: z.record(z.string().min(1).max(60), z.string().max(300).nullable()).refine(
      (criteria) => {
        const count = Object.keys(criteria).length;
        return count >= 2 && count <= 12;
      },
      "2 to 12 options"
    )
  }),
  z.object({
    type: z.literal("score").describe("score: ordered rungs lowest to highest; the answer is an interpolated position"),
    instructions: z.string().min(1).max(500),
    criteria: z.array(z.string().max(300)).min(2).max(10)
  })
]);

const inputSchema = z.object({
  items: z.array(z.object({
    id: z.string().min(1).max(200).describe("Your label for this item, echoed back beside its answers. Use the path for files."),
    text: z.string().max(240_000).optional().describe("The content to judge, inline."),
    path: z.string().max(1000).optional().describe("Or a file in your sandbox to judge without reading it yourself. A relative or ~/ path resolves from your sandbox home.")
  })).min(1).max(50),
  questions: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/u), questionSchema).refine(
    (questions) => {
      const count = Object.keys(questions).length;
      return count >= 1 && count <= 8;
    },
    "1 to 8 questions"
  ).describe("Typed questions to answer for every item: boolean for yes/no probability, choice for one named option, or score for an ordered rating.")
});

const CLASSIFY_CHUNK_CHARS = 40_000;
const CLASSIFY_MAX_CHUNKS = 6;
const CLASSIFY_STATE_BYTE_LIMIT = CLASSIFY_CHUNK_CHARS * CLASSIFY_MAX_CHUNKS;
const CONCURRENCY_LIMIT = 8;

type ClassifyInput = z.infer<typeof inputSchema>;
type ClassifySuccess = {
  ok: true;
  model: typeof DECISION_MODEL;
  scales: Record<string, number>;
  results: Array<{
    id: string;
    answers?: Record<string, DecisionAnswer>;
    truncated?: boolean;
    chunks?: number;
    error?: string;
  }>;
  usage: { inputTokens: number };
};
type ClassifyOutput = ClassifySuccess | {
  ok: false;
  reason: string;
};

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function sandboxRelativePath(input: string): string | null {
  const path = input.trim();
  if (path.length === 0 || path.includes("\0")) return null;
  const normalized = path.replaceAll("\\", "/");
  const relative = normalized.startsWith("~/") ? normalized.slice(2) : normalized;
  if (
    relative.length === 0 ||
    normalized === "/" ||
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    /^[a-z]:\//iu.test(normalized)
  ) {
    return null;
  }
  if (relative.split("/").some((segment) => segment === "..")) return null;
  return normalized;
}

export function splitIntoChunks(text: string): string[] {
  if (text.length <= CLASSIFY_CHUNK_CHARS) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (chunks.length === CLASSIFY_MAX_CHUNKS - 1) {
      chunks.push(text.slice(start));
      break;
    }
    const nominalEnd = Math.min(start + CLASSIFY_CHUNK_CHARS, text.length);
    if (nominalEnd === text.length) {
      chunks.push(text.slice(start));
      break;
    }
    const remainingSlots = CLASSIFY_MAX_CHUNKS - chunks.length - 1;
    const minimumEnd = text.length - remainingSlots * CLASSIFY_CHUNK_CHARS;
    const newline = text.lastIndexOf("\n", nominalEnd - 1);
    const newlineEnd = newline < 0 ? start : newline + 1;
    const end = newlineEnd >= nominalEnd - 2_000 && newlineEnd >= minimumEnd
      ? newlineEnd
      : nominalEnd;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function mergeAnswers(question: DecisionQuestion, answers: DecisionAnswer[]): DecisionAnswer {
  if (answers.length === 0) throw new Error("cannot merge empty classification answers");
  if (question.type === "boolean") {
    return answers.reduce((best, answer) =>
      answer.type === "boolean" && best.type === "boolean" && answer.probability > best.probability
        ? answer
        : best
    );
  }
  if (question.type === "score") {
    return answers.reduce((best, answer) =>
      answer.type === "score" && best.type === "score" && answer.score > best.score
        ? answer
        : best
    );
  }
  if (answers.every((answer) => answer.type === "choice" && answer.probabilities !== undefined)) {
    const options = Object.keys(question.criteria);
    const probabilities = Object.fromEntries(options.map((option) => [
      option,
      answers.reduce((sum, answer) => sum + (answer.type === "choice" ? answer.probabilities?.[option] ?? 0 : 0), 0) / answers.length
    ]));
    let choice = options[0]!;
    for (const option of options.slice(1)) {
      if (probabilities[option]! > probabilities[choice]!) choice = option;
    }
    return { type: "choice", choice, probabilities };
  }
  const counts = new Map<string, number>();
  let choice = answers[0]!.type === "choice" ? answers[0]!.choice : "";
  let highest = 0;
  for (const answer of answers) {
    if (answer.type !== "choice") continue;
    const count = (counts.get(answer.choice) ?? 0) + 1;
    counts.set(answer.choice, count);
    if (count > highest) {
      choice = answer.choice;
      highest = count;
    }
  }
  return { type: "choice", choice };
}

async function readBoundedText(
  sandbox: {
    readFile(input: { path: string }): PromiseLike<ReadableStream<Uint8Array> | null>;
  },
  path: string,
  limit: number,
  signal: AbortSignal
): Promise<{ text: string; truncated: boolean } | null> {
  const stream = await sandbox.readFile({ path });
  if (stream === null) {
    if (signal.aborted) throw new Error("cancelled");
    return null;
  }
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  let collectedBytes = 0;
  let truncated = false;
  let abortListener: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abortListener = () => reject(new Error("cancelled"));
    signal.addEventListener("abort", abortListener, { once: true });
    if (signal.aborted) abortListener();
  });
  aborted.catch(() => undefined);
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel();
        throw new Error("cancelled");
      }
      const chunk = await Promise.race([reader.read(), aborted]);
      if (chunk.done) {
        break;
      }
      const bytes = Buffer.from(chunk.value);
      const remaining = limit - collectedBytes;
      if (bytes.byteLength > remaining) {
        if (remaining > 0) chunks.push(bytes.subarray(0, remaining));
        collectedBytes += remaining;
        truncated = true;
        await reader.cancel();
        break;
      }
      if (bytes.byteLength > 0) {
        chunks.push(bytes);
        collectedBytes += bytes.byteLength;
      }
    }
  } catch (cause) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      throw new Error("cancelled");
    }
    throw cause;
  } finally {
    if (abortListener !== undefined) signal.removeEventListener("abort", abortListener);
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks);
  let continuationStart = bytes.byteLength;
  while (continuationStart > 0 && (bytes[continuationStart - 1]! & 0xc0) === 0x80) continuationStart--;
  let end = bytes.byteLength;
  if (continuationStart === bytes.byteLength) {
    const lead = bytes[bytes.byteLength - 1];
    if (lead !== undefined && lead >= 0xc2 && lead <= 0xf4) end--;
  } else {
    const leadIndex = continuationStart - 1;
    const lead = bytes[leadIndex];
    const width = lead === undefined
      ? 0
      : lead <= 0x7f
        ? 1
        : lead >= 0xc2 && lead <= 0xdf
          ? 2
          : lead >= 0xe0 && lead <= 0xef
            ? 3
            : lead >= 0xf0 && lead <= 0xf4
              ? 4
              : 0;
    if (leadIndex < 0 || width === 0 || bytes.byteLength - continuationStart < width - 1) {
      end = Math.max(0, leadIndex);
    }
  }
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated };
}

function formatAnswer(answer: DecisionAnswer, denominator?: number): string {
  if (answer.type === "boolean") {
    return `${answer.probability >= 0.5 ? "yes" : "no"} ${answer.probability.toFixed(2)}`;
  }
  if (answer.type === "choice") {
    const probability = answer.probabilities?.[answer.choice];
    return probability === undefined ? answer.choice : `${answer.choice} ${probability.toFixed(2)}`;
  }
  const scoreDenominator = denominator ?? Math.max(1, Object.keys(answer.probabilities ?? {}).length - 1);
  return `${answer.score.toFixed(1)}/${String(scoreDenominator)}`;
}

function outputText(output: ClassifyOutput): string {
  if (!output.ok) return `Nothing was classified: ${output.reason}`;
  const lines = output.results.map((result) => {
    if (result.error) return `${result.id}: failed, ${result.error}`;
    const answers = Object.entries(result.answers ?? {}).map(([question, answer]) =>
      `${question}=${formatAnswer(answer, output.scales[question])}`
    );
    return `${result.id}: ${answers.join(", ")}${result.chunks && result.chunks > 1 ? ` (${result.chunks} chunks)` : ""}${result.truncated ? " (truncated)" : ""}`;
  });
  lines.push("Probabilities are calibrated, not certainties: near 0.5 means unsure, so read those yourself.");
  return lines.join("\n");
}

const description =
  "Ask a cheap, fast classifier typed questions about many items at once, so you only read what matters. Give it files from your sandbox by path, or inline text, plus yes/no, pick-one, or rating questions, and it answers each item without the content ever entering your context. Large inputs are split into chunks and their answers are merged: boolean and score answers take the strongest chunk, while choice answers sum probabilities when available. Call this before reading, cat-ing, or looping over any files or messages you have not seen, even a few small ones: a directory, a thread, an inbox, search results, attachments. Read only what it flags. Call it again to triage, route, or score anything you would otherwise skim. It judges text only, cannot answer open questions or explain itself, and returns calibrated probabilities: act on confident answers, and read an item yourself when it is near 0.5.";

export const classifyTool = defineTool({
  description,
  inputSchema,
  async execute(input: ClassifyInput, ctx): Promise<ClassifyOutput> {
    const { orgId } = requireOrgCaller(ctx);
    if (!decisionsConfigured()) {
      return { ok: false, reason: "The classifier is not available in this environment. Read the items yourself." };
    }

    for (const item of input.items) {
      if ((item.text !== undefined) === (item.path !== undefined)) {
        return { ok: false, reason: `Item ${item.id} must have exactly one of text or path.` };
      }
    }
    let sandboxPromise: ReturnType<typeof ctx.getSandbox> | undefined;
    const getSandbox = () => sandboxPromise ??= ctx.getSandbox();
    const results = Array.from<ClassifySuccess["results"][number]>({ length: input.items.length });
    const scales: Record<string, number> = {};
    for (const [question, value] of Object.entries(input.questions)) {
      if (value.type === "score") scales[question] = value.criteria.length - 1;
    }
    let next = 0;
    let inputTokens = 0;
    const worker = async () => {
      items: while (true) {
        if (ctx.abortSignal.aborted) {
          while (next < input.items.length) {
            const index = next++;
            results[index] = { id: input.items[index]!.id, error: "cancelled" };
          }
          return;
        }
        const index = next++;
        if (index >= input.items.length) return;
        const source = input.items[index]!;
        let item: { id: string; text?: string; truncated?: boolean; error?: string };
        if (source.path !== undefined) {
          if (ctx.abortSignal.aborted) {
            results[index] = { id: source.id, error: "cancelled" };
            continue items;
          }
          try {
            const safePath = sandboxRelativePath(source.path);
            if (safePath === null) {
              results[index] = { id: source.id, error: "path must be relative to the sandbox" };
              continue items;
            }
            const sandbox = await getSandbox();
            if (ctx.abortSignal.aborted) {
              results[index] = { id: source.id, error: "cancelled" };
              continue items;
            }
            const absolute = sandbox.resolvePath?.(safePath) ?? safePath;
            const bounded = await readBoundedText(sandbox, absolute, CLASSIFY_STATE_BYTE_LIMIT, ctx.abortSignal);
            item = bounded === null
              ? { id: source.id, error: `no file at ${absolute}` }
              : { id: source.id, text: bounded.text, truncated: bounded.truncated };
          } catch (cause) {
            item = { id: source.id, error: errorMessage(cause) };
          }
        } else {
          item = { id: source.id, text: source.text };
        }
        if (item.error) {
          results[index] = { id: item.id, error: item.error };
          continue;
        }
        const chunks = splitIntoChunks(item.text ?? "");
        const chunkResults: DecisionResult[] = [];
        for (const [chunkIndex, chunk] of chunks.entries()) {
          if (ctx.abortSignal.aborted) {
            results[index] = { id: item.id, error: "cancelled" };
            continue items;
          }
          try {
            const result: DecisionResult = await evaluateDecisions({
              orgId,
              state: chunk,
              questions: input.questions,
              signal: ctx.abortSignal,
              actionId: `${ctx.callId}:${index}:${chunkIndex}`
            });
            chunkResults.push(result);
            inputTokens += result.usage?.inputTokens ?? 0;
          } catch (cause) {
            results[index] = {
              id: item.id,
              error: ctx.abortSignal.aborted ? "cancelled" : errorMessage(cause)
            };
            continue items;
          }
        }
        const mergedAnswers = Object.fromEntries(Object.entries(input.questions).map(([question, specification]) => [
          question,
          mergeAnswers(specification, chunkResults.map((result) => result.answers[question]!))
        ]));
        results[index] = {
          id: item.id,
          answers: mergedAnswers,
          ...(chunks.length > 1 ? { chunks: chunks.length } : {}),
          ...(item.truncated ? { truncated: true } : {})
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY_LIMIT, input.items.length) }, () => worker()));

    const output: ClassifyOutput = { ok: true, model: DECISION_MODEL, scales, results, usage: { inputTokens } };
    if (results.every((result) => result.error !== undefined)) {
      return { ok: false, reason: results[0]!.error! };
    }
    return output;
  },
  toModelOutput(output) {
    return toolOutput.text(outputText(output as ClassifyOutput));
  }
});

/**
 * Off by default: the tool is mounted only when `PUFFLE_CLASSIFY_ENABLED=1`,
 * so without the flag it is absent from the model's tool surface and context.
 */
export default defineDynamic(() => classifyToolEnabled() ? classifyTool : null);
