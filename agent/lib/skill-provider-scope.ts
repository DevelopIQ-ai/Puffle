import { query } from "@puffle/memory";
import { canManageWorkspaceConfig, type OrgCaller } from "./org.ts";

export interface SkillProviderRegistrationScope { name: string; revision: number }

/** A known skill API requirement does not need an unrelated documentation MCP.
 * This only selects the route; endpoint/auth documentation, public-network,
 * registration and credential checks still run through Executor normally. */
export async function verifiedSkillProviderScope(caller: OrgCaller,
  scope: SkillProviderRegistrationScope, integration: string): Promise<boolean> {
  if (caller.principalType !== "user" || !canManageWorkspaceConfig(caller)) return false;
  const rows = await query(`SELECT 1 FROM org_skill_setups setup
    JOIN org_skills skill ON skill.org_id=setup.org_id AND skill.slug=setup.slug
      AND skill.revision=setup.skill_revision AND skill.enabled=true AND skill.deleted=false
    WHERE setup.org_id=$1 AND setup.slug=$2 AND setup.skill_revision=$3
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(setup.configuration->'requirements') requirement
        WHERE requirement->>'integration'=$4)`, [caller.orgId, scope.name, scope.revision, integration]);
  return rows.length === 1;
}
