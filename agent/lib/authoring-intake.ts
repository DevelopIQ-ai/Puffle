import { z } from "zod";

const decision = {
  id: z.string().trim().min(1).max(80),
  area: z.enum(["inputs", "behavior", "trigger", "delivery"])
};
const value = z.string().trim().min(1).max(1000);

/** A decision inventory, not a fixed questionnaire: resolved areas need no card. */
export const authoringIntakeSchema = z.object({
  decisions: z.array(z.discriminatedUnion("status", [
    z.object({ ...decision, status: z.literal("resolved"), value }).strict(),
    z.object({ ...decision, status: z.literal("default"), value }).strict(),
    z.object({ ...decision, status: z.literal("question") }).strict(),
    z.object({ ...decision, status: z.literal("dependent"), dependsOn: decision.id }).strict()
  ])).min(4).max(32).describe(
    "Account for inputs, behavior, trigger, and delivery after reading supplied artifacts and available resources. Record explicit facts and prior answers as resolved, permitted routine defaults as default, every independent open choice as question, and only choices unlocked by an unanswered question as dependent."
  ),
  followUp: z.object({
    answerId: decision.id,
    newInformation: value.describe("The new requirement or discovered ambiguity unlocked by this earlier answer; not an already answerable choice.")
  }).strict().optional().describe("Required for a later authoring batch. Name its resolved prerequisite and what became newly answerable.")
}).strict();

export const AUTHORING_INTAKE_POLICY =
  "For agent authoring, finish discovery, then pass intake with the questions batch. This applies to every authoring call, including a single question or a dependent follow-up: never use the legacy question-only input for authoring. Account for inputs, behavior, trigger, and delivery as resolved facts, permitted defaults, questions, or dependent decisions. Include every question decision in this call. Preserve earlier answers as resolved; use followUp only for new information unlocked by a resolved prerequisite. When no material choices remain, create the agent directly without a question call. The intake is internal preparation, not text to show the person.";

export function validateAuthoringIntake(
  input: { intake?: z.infer<typeof authoringIntakeSchema>; questions: readonly { id: string }[] },
  ctx: z.RefinementCtx
) {
  if (input.intake === undefined) return;
  const { decisions, followUp } = input.intake;
  const issue = (message: string) => ctx.addIssue({ code: "custom", path: ["intake"], message });
  const ids = new Set(decisions.map(item => item.id));
  if (ids.size !== decisions.length) issue("Intake decision IDs must be unique.");
  for (const area of ["inputs", "behavior", "trigger", "delivery"] as const) {
    if (!decisions.some(item => item.area === area)) issue(`Account for ${area} before asking authoring questions.`);
  }
  const open = new Set(decisions.filter(item => item.status === "question").map(item => item.id));
  const questions = new Set(input.questions.map(item => item.id));
  if (open.size !== questions.size || [...open].some(id => !questions.has(id))) {
    issue("Include every open intake decision in this batch, and ask only those decisions. Keep resolved facts and defaults out of the cards.");
  }
  for (const item of decisions) {
    if (item.status === "dependent" && !open.has(item.dependsOn)) {
      issue(`Deferred decision ${item.id} must depend on a question in this batch; otherwise resolve it or ask it now.`);
    }
  }
  if (followUp !== undefined && !decisions.some(item => item.id === followUp.answerId && item.status === "resolved")) {
    issue("A follow-up must name a resolved earlier answer in the intake.");
  }
}
