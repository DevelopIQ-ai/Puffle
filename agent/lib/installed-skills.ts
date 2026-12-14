import { query } from "@puffle/memory";
import type { SkillSource } from "./skill-repositories.ts";

/** Public, revision-bound execution metadata. Credentials are never read here. */
export async function installedSkillExecutionSetup(orgId: string, slug: string, revision: number): Promise<{
  runtime: string; requirements: { integration: string; required: boolean }[];
} | null> {
  const [row] = await query<{ runtime: string; requirements: { integration: string; required: boolean }[] }>(`SELECT configuration->>'runtime' AS runtime,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('integration',item->>'integration','required',item->'required'))
      FROM jsonb_array_elements(configuration->'requirements') item), '[]'::jsonb) AS requirements FROM org_skill_setups
    WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, slug, revision]);
  return row ?? null;
}

/** Sources are revision-bound metadata, not another memory or credential store. */
export async function installedSkillSource(orgId: string, slug: string): Promise<{ source: SkillSource; revision: number } | null> {
  const rows = await query<{ source: SkillSource; revision: number }>(
    `SELECT source.source, skill.revision FROM org_skill_sources source
     JOIN org_skills skill ON skill.org_id = source.org_id AND skill.slug = source.slug
       AND skill.revision = source.skill_revision
     WHERE skill.org_id = $1 AND skill.slug = $2 AND skill.enabled = true AND skill.deleted = false`, [orgId, slug]
  );
  return rows[0] ?? null;
}
