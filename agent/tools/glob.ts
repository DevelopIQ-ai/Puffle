import { defineTool, type ToolContext } from "eve/tools";
import { glob } from "eve/tools/glob";
import { withCachedRipgrepProbe } from "../lib/ripgrep-probe-cache";

/**
 * Eve's own `glob`, with the same description and schemas, run on a sandbox
 * that remembers whether ripgrep works on this machine. Eve probes for ripgrep
 * before every search, which made each glob two sandbox commands.
 */
export default defineTool({
  label: glob.label,
  description: glob.description,
  inputSchema: glob.inputSchema,
  outputSchema: glob.outputSchema,
  async execute(input, ctx) {
    const cached = new Proxy(ctx, {
      get(target, key) {
        if (key === "getSandbox") {
          return async () => withCachedRipgrepProbe(await target.getSandbox());
        }
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
    }) as ToolContext;
    return await glob.execute(input, cached);
  }
});
