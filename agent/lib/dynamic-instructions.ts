import type { DynamicContext } from "eve";
import { defineDynamic, defineInstructions, type InstructionsDefinition } from "eve/instructions";

type ResolveInstructions = (ctx: DynamicContext) => InstructionsDefinition | null | Promise<InstructionsDefinition | null>;
type InstructionValues = Pick<InstructionsDefinition, Extract<keyof InstructionsDefinition, string>>;

function memoInstructions(scope: "session" | "turn", resolve: ResolveInstructions) {
  return defineDynamic(async ctx => {
    const instructions = await ctx.memo<InstructionValues | null>([scope, scope === "session" ? ctx.session.id : ctx.turn?.id ?? null],
      async () => {
        const value = await resolve(ctx);
        return value === null ? null : Object.fromEntries(Object.entries(value)) as InstructionValues;
      });
    return instructions === null ? null : defineInstructions(instructions);
  });
}

export const perSessionInstructions = (resolve: ResolveInstructions) => memoInstructions("session", resolve);
export const perTurnInstructions = (resolve: ResolveInstructions) => memoInstructions("turn", resolve);
