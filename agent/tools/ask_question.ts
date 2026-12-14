import { defineWorkflowTool, type ToolQuestion, type ToolAnswer } from "eve/tools";
import { z } from "zod";
import { AUTHORING_INTAKE_POLICY, authoringIntakeSchema, validateAuthoringIntake } from "../lib/authoring-intake.ts";

const optionSchema = z.object({
  description: z.string().min(1).max(200).describe("One short sentence on the impact or tradeoff of choosing this option."),
  label: z.string().min(1).max(80).describe("User-facing label, 1-5 words.")
});

const singleQuestionSchema = z.object({
  options: z.array(optionSchema).optional().describe("Two or three mutually exclusive choices, recommended option first. Omit for an open-ended question. Never include an \"Other\" option; the user can always type their own answer."),
  question: z.string().min(1).max(2000).describe("The question to show the user, with the context needed to answer it.")
});

const batchQuestionSchema = z.object({
  id: z.string().trim().min(1).max(80).describe("A unique decision ID within this batch, returned with its answer."),
  question: z.string().trim().min(1).max(2000),
  options: z.array(optionSchema).min(2).optional().describe("Concrete choices for this decision. Include every discovered matching resource. Omit only for an open-ended question.")
}).strict().refine(
  input => input.options === undefined || new Set(input.options.map(option => option.label.trim().toLowerCase())).size === input.options.length,
  "Option labels must be unique within each question"
);

const inputSchema = z.union([
  z.object({
    intake: authoringIntakeSchema.optional().describe("Required when preparing questions to create an agent; omitted for ordinary conversation questions."),
    questions: z.array(batchQuestionSchema).min(1).max(8).describe("Every currently unresolved independent decision, presented together before waiting for answers.")
  }).strict().refine(
    input => new Set(input.questions.map(question => question.id)).size === input.questions.length,
    "Question IDs must be unique within the batch"
  ).superRefine(validateAuthoringIntake),
  singleQuestionSchema.strict()
]);

type AskQuestionOutput =
  | { answer: string; status: "answered" }
  | { status: "skipped" }
  | { status: "cancelled" }
  | { status: "unavailable" };

const DESCRIPTION = [
  "Ask the user a question and wait for the answer. Use this only when you cannot make good progress without the user's input: to choose between materially different approaches, fill in a missing requirement, or confirm something risky or irreversible. Do not ask for information you can find with your other tools: search memory and the conversation before asking the person for a fact about themselves, such as a name, email, phone number, company, or role, and ask only for what stays missing. Do not ask the user to confirm routine steps.",
  "",
  "Usage:",
  AUTHORING_INTAKE_POLICY,
  "- Prefer one call with questions: [{ id, question, options? }]. Finish the available discovery first, then include every currently unresolved independent decision in that batch. Do not make separate calls or wait between independent questions. A batch may contain one question when only one decision remains.",
  "- Each question asks one focused decision. Do not ask about facts already supplied, settings resolved by discovery, or settings covered by a permitted default. A later batch is appropriate only when an earlier answer unlocks new discovery or a genuinely dependent decision.",
  "- For a decision, offer concrete mutually exclusive options. Put the option you recommend first and end its label with \"(Recommended)\". Include every discovered matching resource, even when there are more than three. Never put a list of selectable resources in the question text instead of options.",
  "- Do not add an \"Other\" option; the user can always type their own answer.",
  "- The result's `answer` is the chosen option's label or the user's own words.",
  "- A batch returns answers keyed by the supplied question IDs. A reply delegating a routine choice, such as \"you decide\", permits a supported default where policy allows it; it does not approve publishing, external delivery to an unnamed recipient, or other consequential actions.",
  "- If the status is \"skipped\", the user chose not to answer that question; continue with your best judgment and state the assumption you made.",
  "- If the status is \"cancelled\", the conversation moved on before the user answered; respond to their latest message instead.",
  "- If the status is \"unavailable\", no one can answer in this session; continue with your best judgment and state the assumption you made."
].join("\n");

function toRequest(input: z.infer<typeof singleQuestionSchema>): ToolQuestion {
  const options = input.options === undefined || input.options.length === 0
    ? undefined
    : input.options.map(option => ({ description: option.description, id: option.label, label: option.label }));
  return {
    allowFreeform: true,
    display: options === undefined ? "text" : "select",
    prompt: input.question,
    ...(options === undefined ? {} : { options })
  };
}

function toOutput(response: ToolAnswer): AskQuestionOutput {
  if (response.status !== "answered") return { status: response.status };
  const answer = response.optionId ?? response.text?.trim() ?? "";
  return answer.length === 0 ? { status: "skipped" } : { answer, status: "answered" };
}

export default defineWorkflowTool({
  description: DESCRIPTION,
  inputSchema,
  async execute(input, ctx) {
    "use workflow";
    if ("questions" in input) {
      const answers = await Promise.all(input.questions.map(async question => ({
        id: question.id,
        ...toOutput(await ctx.ask(toRequest(question)))
      })));
      return { answers };
    }
    return toOutput(await ctx.ask(toRequest(input)));
  }
});
