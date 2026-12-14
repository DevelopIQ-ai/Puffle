import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { sleepUntilE2EReleased } from "../lib/e2e-tool-start";

/** Test-only: hold the current step open so a crash can land mid-step.
 *
 * This tool is only registered when `PUFFLE_MOCK_MODEL=1` is set at runtime.
 * In production turns it is absent from the model's tool surface and context.
 */
export default defineDynamic(async () => {
      if (process.env.PUFFLE_MOCK_MODEL !== "1") return null;
      return {
        harness_sleep: defineTool({
          description: "Wait for the given number of milliseconds, then return. Used only by harness durability tests.",
          inputSchema: z.object({ marker: z.string(), ms: z.number().int().min(0).max(120000) }),
          async execute({ marker, ms }) {
            await sleepUntilE2EReleased(marker, ms);
            return { sleptMs: ms };
          }
        })
      };
    });
