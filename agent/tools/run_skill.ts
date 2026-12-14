import { defineTool } from "eve/tools";
import { never } from "eve/tools/approval";
import { runSkillInputSchema } from "../lib/skill-run-contract.ts";

/**
 * The dedicated run verb for installed workspace skills. It exists beside the
 * `skill` tool because that tool's giant action list left the model guessing:
 * it reached for `eve__skill`, which only serves Puffle's built-in skills, and
 * then imitated the skill instead of running it. This one name cannot be
 * confused: `run_skill` runs an installed skill, `skill` action load reads it,
 * `eve__skill` knows neither.
 */
export default defineTool({
  description:
    "Run an installed workspace skill (the skills named in the Workspace skills block) end-to-end on an isolated, firewalled computer with the pinned repository already extracted. This is the run verb for installed skills: `skill` action load only reads a skill's procedure, and `eve__skill` serves only Puffle's built-in skills; it cannot read or run these. The run must match the saved execution contract exactly outside declared <parameter> slots: command argv, dependency setup argv, data files and public hosts all come from the contract saved at configure. A fileParameters slot additionally requires its value to be a relative path supplied in this run's files and allowed by the contract. Supply preparation evidence for the contract's preparation, planning and search steps; `skill` action setup_status lists them as pendingPreparation. Use purpose diagnostic for setup checks only: it may match a template, or probe a documented entrypoint with just --help, -h, help, --version or version after its literal prefix. Before any contract exists the whole argv must be literal elements ending in such a flag; that probe is how required flags and file inputs are discovered at configure time. After a task run, complete saved judging and processing steps with `skill` action finalize. If the pinned engine requires a host capability such as web search, use a saved execution.adapters wrapper and execution.hostCapabilities grant. The wrapper calls puffle_executor.web_search (Python) or webSearch (Node), retains evidence, then invokes the pinned engine with its documented capability flags. SDK availability alone does not connect an upstream engine. Load repository_skills and repair existing saved contracts before retrying a missing capability. Never pass credentials: provider keys arrive only through the verified secure forms and the broker attaches them at the endpoint.",
  inputSchema: runSkillInputSchema,
  approval: never(),
  async execute(input, ctx) {
    const { executeInstalledSkill } = await import("../lib/installed-skill-runs.ts");
    return executeInstalledSkill(ctx, { action: "execute", ...input });
  }
});
