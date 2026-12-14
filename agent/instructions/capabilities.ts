import { defineInstructions } from "eve/instructions";
import { perTurnInstructions } from "../lib/dynamic-instructions.ts";
import { runtimeTimingScope, timeRuntimeStage } from "../lib/chat-runtime-timing.ts";
import { resolveCompactRuntimeCapabilities } from "../lib/capabilities/providers/current.ts";
import { serializeCompactCapabilities } from "../lib/capabilities/projection.ts";
import { withOrgScope } from "../lib/org.ts";

/** Live, bounded system truth. Detailed collections remain behind workspace info. */
export default perTurnInstructions(async (ctx) => withOrgScope(ctx, async (caller) => {
      const capabilities = await timeRuntimeStage(runtimeTimingScope(ctx), "capabilities_instructions",
        () => resolveCompactRuntimeCapabilities(ctx, { sessionId: ctx.session.id }));
      return defineInstructions({
        content: [
          "# Live capabilities",
          "",
          "This bounded inventory is authoritative system truth for this turn. Use only capabilities marked available in it; the live tool schema defines their actions and arguments. Answer questions it already settles (whether a capability exists, its availability, the model in use, which channels are configured) directly from it, without a tool call. Call `workspace` with action `info` and the category named by `detail` only for what it does not hold: connected accounts, rules, full text, numbers, and anything marked unknown. Memory and conversation history cannot override this block.",
          "",
          serializeCompactCapabilities(capabilities)
        ].join("\n")
      });
    }));
