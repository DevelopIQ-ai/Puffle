import { defineState } from "eve/context";
import { defineTool } from "eve/tools";
import { z } from "zod";

const ID_LIMIT = 64;
const TITLE_LIMIT = 200;
const MAX_ITEMS = 50;

const statusSchema = z.enum(["pending", "in_progress", "completed", "cancelled"]);
const itemSchema = z.object({
  id: z.string().trim().min(1).max(ID_LIMIT),
  title: z.string().trim().min(1).max(TITLE_LIMIT),
  status: statusSchema
}).strict();

const inputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("set"), items: z.array(itemSchema).max(MAX_ITEMS) }).strict()
]);

type PlanItem = z.infer<typeof itemSchema>;

// Session-scoped working memory: the list lives in the workflow world beside
// the checkpoints, so it outlives compaction and process restarts without
// touching a tenant store. Every write replaces the whole list, which is
// naturally idempotent, so a retried step cannot duplicate work.
const plan = defineState("puffle.todo", () => ({ items: [] as PlanItem[] }));

export default defineTool({
  description:
    "Create and maintain the session's task list for multi-step work, so the person can see what is happening and what remains. " +
    "Use it when the work has several distinct pieces (not merely several tool calls for one piece), when the person gives several tasks at once, or when they ask for a plan. When in doubt, track it. " +
    "Skip it for a single action, one quick lookup, or purely conversational work. " +
    "Keep exactly one item in_progress while work remains, name items specifically, cancel items that are no longer needed, and mark an item completed only when its work is actually done. " +
    "Send the whole list in every `set` call, in the same step as the work it reflects: a todo write is never its own step. The list survives context compaction, so call `list` to recover it when unsure. An empty list clears the plan.",
  inputSchema,
  async execute(input) {
    switch (input.action) {
      case "list":
        return { ok: true, items: plan.get().items };
      case "set": {
        const ids = new Set<string>();
        for (const item of input.items) {
          if (ids.has(item.id)) {
            return { ok: false, error: "duplicate_id", items: plan.get().items };
          }
          ids.add(item.id);
        }
        plan.update(() => ({ items: input.items }));
        return { ok: true, items: plan.get().items };
      }
    }
  }
});
