import { defineTool } from "eve/tools";
import { isAbsolute } from "node:path";
import { readFile } from "eve/tools/read_file";
import { writeFile } from "eve/tools/write_file";

const UNREAD = /must read file|has been modified since it was last read/u;
const SHOWN_CHARS = 20_000;

/** Eve's provided tools return one value; the type also allows a stream, whose last value is the answer. */
async function settled<T>(output: T | AsyncIterable<T> | Promise<T | AsyncIterable<T>>): Promise<T> {
  const value = await output;
  if (typeof value !== "object" || value === null || !(Symbol.asyncIterator in value)) return value as T;
  let last: T | undefined;
  for await (const item of value as AsyncIterable<T>) last = item;
  if (last === undefined) throw new Error("The file tool returned nothing.");
  return last;
}

/**
 * Eve's write_file refuses to replace a file the model has not read since it
 * last changed, including one the model itself made with bash. Each refusal
 * cost a read_file call. This refusal reads the file in the same call, so the
 * model sees what it would replace and its next write goes through.
 */
export default defineTool({
  ...writeFile,
  async execute(input, ctx) {
    if (!isAbsolute(input.filePath)) throw new Error("filePath must be an absolute path.");
    try {
      return await settled(writeFile.execute(input, ctx));
    } catch (error) {
      if (!(error instanceof Error) || !UNREAD.test(error.message)) throw error;
      const current = await settled(readFile.execute({ filePath: input.filePath }, ctx));
      const shown = current.content.length > SHOWN_CHARS ? `${current.content.slice(0, SHOWN_CHARS)}\n[cut at ${String(SHOWN_CHARS)} characters]` : current.content;
      const rest = current.truncated || current.content.length > SHOWN_CHARS ? " Only part of it is shown; read_file the rest if it matters." : "";
      throw new Error(`Nothing was written: ${input.filePath} changed since you last read it. Its current contents are below.${rest} Call write_file again to replace them.\n\n${shown}`);
    }
  }
});
