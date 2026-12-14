/** The fields persisted for a tenant skill that define its virtual SKILL.md. */
export interface SkillFileSource {
  slug: string;
  description: string;
  markdown: string;
}

const SKILL_SLUG = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;

export function isValidSkillSlug(slug: string): boolean {
  return SKILL_SLUG.test(slug);
}

function assertValidSkillSlug(slug: string): void {
  if (!isValidSkillSlug(slug)) throw new Error("invalid skill slug");
}

/** The Puffle/Eve path for a generated tenant skill file. */
export function skillFilePath(slug: string): string {
  assertValidSkillSlug(slug);
  return `.agents/skills/${slug}/SKILL.md`;
}

/**
 * Produces Puffle's Eve-compatible SKILL.md body. Enabled state remains Puffle
 * configuration, not file frontmatter, because importing a file into another
 * agent enables it. JSON string syntax is valid YAML, so it
 * safely preserves quotes, newlines, and backslashes in descriptions without
 * introducing frontmatter fields.
 */
export function serializeSkillFile(skill: SkillFileSource): string {
  assertValidSkillSlug(skill.slug);
  return [
    "---",
    `description: ${JSON.stringify(skill.description)}`,
    "---",
    "",
    skill.markdown
  ].join("\n");
}
