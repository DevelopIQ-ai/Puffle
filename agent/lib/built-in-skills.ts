/**
 * The skills puffle ships, kept in a module of its own so the console's client
 * bundle can name them: `system-catalog.ts` reaches the control plane through
 * `@puffle/memory`, which does not belong in a browser.
 */

/** Built-in skills ship with Puffle and are not tenant-authored records. */
export const STATIC_SKILL_CAPABILITIES = [{
  slug: "browser_harness",
  description: "Operate live websites through bounded scripts while Puffle remains the planner.",
  authoritativeTool: "workspace",
  statusSection: "skills"
}, {
  slug: "slack_search",
  description: "Read pasted Slack message links, search connected Slack history in public channels and private channels the person belongs to, and read the relevant threads.",
  authoritativeTool: "workspace",
  statusSection: "integrations"
}, {
  slug: "pr_preview_test",
  description: "Test a connected GitHub pull request against its Preview deployment with browser evidence, and optionally repair it.",
  authoritativeTool: "workspace",
  statusSection: "skills"
}, {
  slug: "last30days",
  description: "Research a topic across recent public Reddit and Hacker News discussions, with connected X evidence when available.",
  authoritativeTool: "workspace",
  statusSection: "skills"
}, {
  slug: "connection_setup",
  description: "Discover, register and sign in to a service that has no built-in connection flow or catalog entry.",
  authoritativeTool: "workspace",
  statusSection: "integrations"
}, {
  slug: "repository_skills",
  description: "Discover, install and execute public repository skills in an isolated workspace-scoped computer.",
  authoritativeTool: "workspace",
  statusSection: "skills"
}] as const;

/**
 * Names a workspace cannot give one of its own skills. A built-in skill is
 * announced and loaded by eve, a workspace skill by `skill`, and two
 * loaders offering one name leaves which body applies up to the model. Reserving
 * the name is the only answer that does not depend on the model reading prose:
 * `test/system-catalog.test.ts` fails if a skill under `agent/skills/` is
 * missing here, so a new built-in reserves its name in the same change.
 */
export const BUILT_IN_SKILL_SLUGS: ReadonlySet<string> = new Set(
  STATIC_SKILL_CAPABILITIES.map((skill) => skill.slug)
);
