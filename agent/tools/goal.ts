import {
  findConsoleChatGoalDispatchByEvent,
  getCurrentConsoleChatGoal,
  getCurrentConsoleChatGoalBudget
} from "@puffle/memory";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { authorizedGoalTurn, type GoalModelControlDependencies } from "../lib/goal-model-controls.ts";
import { withOrgScope } from "../lib/org.ts";

const SUMMARY_LIMIT = 1_000;
const EVIDENCE_LIMIT = 5_500;
const NEXT_STEP_LIMIT = 1_000;

const inputSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("complete").describe("Use only after success criteria are verified."),
    summary: z.string().trim().min(1).max(SUMMARY_LIMIT).describe("Concise verified completion summary."),
    evidence: z.string().trim().min(1).max(EVIDENCE_LIMIT).describe("Concrete evidence that verifies the success criteria.")
  }),
  z.object({
    mode: z.literal("blocked").describe("Use only for a genuine blocker that prevents further progress."),
    summary: z.string().trim().min(1).max(SUMMARY_LIMIT).describe("Concise blocker summary."),
    evidence: z.string().trim().min(1).max(EVIDENCE_LIMIT).describe("Concrete evidence of the blocker."),
    nextStep: z.string().trim().min(1).max(NEXT_STEP_LIMIT).describe("Specific action needed to continue.")
  })
]);

type GoalToolInput = z.infer<typeof inputSchema>;

export type GoalToolDependencies = GoalModelControlDependencies;

const defaultDependencies: GoalToolDependencies = {
  withTenantScope: (ctx, work) => withOrgScope(ctx, work),
  getCurrentGoal: getCurrentConsoleChatGoal,
  getBudget: getCurrentConsoleChatGoalBudget,
  findDispatch: findConsoleChatGoalDispatchByEvent
};

/** The worker may report its assessment, but only the independent evaluator settles Goal Mode. */
export function createGoalTool(overrides?: Partial<GoalToolDependencies>) {
  const dependencies = overrides === undefined ? undefined : { ...defaultDependencies, ...overrides };
  return defineTool({
    description: "Reports the worker's assessment of the current Goal Mode turn. It derives the goal and current turn from verified context, never tool input. An independent evaluator, not this tool, decides whether Goal Mode continues, completes, or pauses.",
    inputSchema,
    async execute(input, ctx) {
      const authorized = await authorizedGoalTurn(ctx, dependencies);
      if (authorized === null) return { reported: false, code: "goal_not_settleable" };
      return { reported: true, mode: input.mode, summary: input.summary };
    }
  });
}

export default createGoalTool();
