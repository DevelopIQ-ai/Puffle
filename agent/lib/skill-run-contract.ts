import { runOperationArgumentsFit } from "./run-operation-contract.ts";
import { z } from "zod";

const relativePath = z.string().min(1).max(200).refine(value => !value.startsWith("/") && !value.includes("\\")
  && value.split("/").every(part => part && part !== "." && part !== ".."), "Use a relative path without traversal.");
const host = z.string().min(3).max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/u);
const operation = z.string().min(1).max(256).regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u);
export const skillBindingSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
  connection: operation,
  tool: operation,
  arguments: z.record(z.string(), z.unknown()).refine(runOperationArgumentsFit, "Operation arguments exceed the shared size or nesting limit.").default({}),
  // Dynamic arguments are explicitly enumerated. Repository input cannot choose a tool or account.
  parameters: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u)).max(30).default([]),
  http: z.object({
    host, path: z.string().min(1).max(256).regex(/^\/[a-zA-Z0-9_./:-]*$/u),
    method: z.enum(["GET", "POST"]).default("GET"),
    query: z.record(z.string(), z.string()).default({}),
    body: z.record(z.string(), z.string()).default({}),
    responsePath: z.array(z.string().max(64)).max(8).default([]),
    environment: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/u)
      .refine(name => !/^(?:PUFFLE_|NODE_|PYTHON|HTTP_|HTTPS_|ALL_|NO_|PATH$|HOME$|LD_|DYLD_|SSL_|REQUESTS_)/u.test(name))).max(8).default([])
  }).strict().optional()
}).strict();

const executionFields = {
  name: z.string().min(1).max(64).describe("The installed skill's name, as listed in the Workspace skills block."),
  runtime: z.enum(["python", "node"]),
  purpose: z.enum(["task", "diagnostic"]).default("task"),
  preparation: z.array(z.object({ id: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u),
    evidence: z.string().min(1).max(2000) }).strict()).max(12).default([])
    .describe("Evidence for the saved contract's preparation, planning and search workflow steps: perform each required step first, then pass {id, evidence} saying what was done and observed. setup_status lists the required step ids as pendingPreparation; a preparation_required error names what is missing."),
  // These argv arrays run only inside the isolated computer, never in Puffle's runtime process.
  command: z.array(z.string().max(4000)).min(1).max(40),
  setup: z.array(z.array(z.string().max(2000)).min(1).max(30)).max(8).default([]),
  files: z.array(z.object({ path: relativePath, text: z.string().max(100_000) }).strict()).max(20).default([]),
  publicHosts: z.array(host).max(30).default([]),
  bindings: z.array(skillBindingSchema).max(10).default([])
};

function executionRefinement(value: { bindings: { name: string }[] }, ctx: z.RefinementCtx) {
  if (JSON.stringify(value).length > 200_000) ctx.addIssue({ code: "custom", message: "Execution input exceeds 200,000 characters." });
  const names = value.bindings.map(binding => binding.name);
  if (new Set(names).size !== names.length) ctx.addIssue({ code: "custom", message: "Binding names must be unique." });
}

export const installedSkillExecutionSchema = z.object({
  action: z.literal("execute"),
  ...executionFields
}).strict().superRefine(executionRefinement);
/** The run_skill tool takes the same execution input without the action field. */
export const runSkillInputSchema = z.object(executionFields).strict().superRefine(executionRefinement);
export type SkillExecutionInput = z.infer<typeof installedSkillExecutionSchema>;
export type SkillBinding = z.infer<typeof skillBindingSchema>;

/** One-off public repository work cannot carry credentials, bindings, or runtime hosts. */
export const repoExecutionSchema = z.object({
  action: z.literal("run_repo"),
  url: z.string().url().max(1000),
  command: executionFields.command,
  reason: z.string().min(1).max(1000)
}).strict();
export type RepoExecutionInput = z.infer<typeof repoExecutionSchema>;
