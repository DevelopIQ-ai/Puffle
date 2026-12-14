import { defineInstructions } from "eve/instructions";
import { perTurnInstructions } from "../lib/dynamic-instructions.ts";
import { runtimeTimingScope, timeRuntimeStage } from "../lib/chat-runtime-timing.ts";
import { enabledOrgSkillSummaries } from "../lib/org-config";
import { estimateTokens, SKILLS_INDEX_TOKEN_BUDGET } from "../lib/usage-estimates.ts";
import { skillIndexEntry } from "../lib/org-skill-authorship.ts";
import { withOrgScope } from "../lib/org";
import { codingBenchProfile } from "../lib/coding-bench.ts";

/**
 * The skills an org wrote for itself, advertised by description so the model
 * pulls a body in with `skill` only when a turn calls for one. Named by their
 * own slug, and puffle's own skill names are reserved at the save path
 * (`BUILT_IN_SKILL_SLUGS`), so no name is offered by two loaders at once. A row
 * saved before that check is announced as `workspace:<slug>` instead, which
 * keeps it loadable while leaving the bare name to eve: no name reaches the
 * model from both blocks, so there is nothing for it to choose between.
 *
 * These are announced as instructions and read out of the org's own database
 * rather than registered as eve dynamic skills, because a dynamic skill lives
 * as a file inside the sandbox: eve opens the sandbox at the start of every
 * turn to write those files, which made a plain text first message wait for a
 * computer to boot before the model saw it. Nothing here touches the sandbox.
 *
 * Resolved per turn, like the org's memory, so a newly saved skill is loadable
 * on the next message. The announcement itself is an index: every enabled
 * skill is listed by name and description, while bodies are charged against a
 * per-session loaded budget at load time. When the index itself would exceed
 * its cap, the listed entries are truncated and the remainder stays reachable
 * by name through `skill`.
 */
export default perTurnInstructions(async (ctx) =>
      codingBenchProfile !== undefined ? null : withOrgScope(ctx, async ({ orgId }) => {
        // The index needs names and descriptions, not every skill's body.
        const skills = await timeRuntimeStage(runtimeTimingScope(ctx), "org_skills_instructions",
          () => enabledOrgSkillSummaries(orgId));
        if (skills.length === 0) return null;
        const entries: string[] = [];
        let used = 0;
        let listed = 0;
        for (const skill of skills) {
          const entry = skillIndexEntry(skill.slug, skill.description);
          const tokens = estimateTokens(`${entry}\n`);
          if (used + tokens > SKILLS_INDEX_TOKEN_BUDGET) break;
          entries.push(entry);
          used += tokens;
          listed += 1;
        }
        const unlisted = skills.length - listed;
        if (unlisted > 0) {
          entries.push(
            `- and ${unlisted} more enabled ${unlisted === 1 ? "skill" : "skills"} not listed here; ` +
            "call `skill` with its name anyway: an unlisted skill still loads by name."
          );
        }
        return defineInstructions({
          content: [
            "# Workspace skills",
            "",
            "The org you are working for wrote the skills below. Call",
            "`skill` with the skill's name to read one, before doing the work,",
            "when the person names it or the request clearly matches a",
            "description. Load the smallest set that covers the task and then",
            "follow what it says. Run an executable installed skill with the",
            "`run_skill` tool. These are separate from the skills in the",
            "Available skills block: `eve__skill` reads only those built-ins and",
            "reports \"No skill named\" for workspace skills.",
            "",
            ...entries
          ].join("\n")
        });
      }));
