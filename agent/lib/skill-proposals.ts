import { createHash } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import { installedSkillSource } from "./installed-skills.ts";
import { OrgConfigConflictError, OrgConfigError } from "./org-config.ts";
import { missingSetupCredentials, type SkillSource } from "./skill-repositories.ts";
import { saveSkillSetup, validateSkillSetup } from "./skill-setup.ts";
import { skillProviderDefinitionsSchema, type SkillSetupConfiguration } from "./skill-setup-contract.ts";
import { saveSkillProviderDefinitions, validateSkillProviderDefinitions } from "./skill-provider-preparation.ts";

export interface SkillProposal {
  id: string;
  revision: number;
  source: SkillSource;
  configuration: SkillSetupConfiguration;
  providerDefinitions: ReturnType<typeof skillProviderDefinitionsSchema.parse>;
}

function sourcePin(source: SkillSource) {
  return JSON.stringify([source.kind, source.url, source.repository, source.commit, source.path, source.sha256]);
}

/** A draft grants no runtime or provider permissions. Only the console manager route publishes it. */
export async function proposeSkillSetup(orgId: string, name: string, revision: number, value: unknown,
  definitions: unknown, identity: { sessionId: string; callId: string }) {
  const installed = await installedSkillSource(orgId, name);
  if (!installed || installed.revision !== revision) throw new OrgConfigConflictError(installed?.revision ?? 0);
  const configuration = validateSkillSetup(value);
  if (["python", "node"].includes(configuration.runtime) && !configuration.execution?.commands.length) {
    throw new OrgConfigError("An executable proposal needs its complete execution contract.");
  }
  if (installed.source.setupDocumentsComplete === false || !installed.source.setupCredentials
    || missingSetupCredentials(configuration, installed.source.setupCredentials).length) {
    throw new OrgConfigError("Read the complete pinned setup inventory and declare every provider before proposing.");
  }
  const providerDefinitions = skillProviderDefinitionsSchema.parse(definitions ?? []);
  if (configuration.requirements.some(item => !providerDefinitions.some(entry => entry.integration === item.integration))) {
    throw new OrgConfigError("Classify every required and optional provider in this proposal.");
  }
  validateSkillProviderDefinitions(configuration, providerDefinitions);
  const id = createHash("sha256").update(JSON.stringify({ name, revision, source: sourcePin(installed.source),
    configuration, providerDefinitions, ...identity })).digest("hex");
  const rows = await query(`WITH current AS (
    SELECT org_id,slug,revision FROM org_skills WHERE org_id=$1 AND slug=$2 AND revision=$3
      AND enabled=true AND deleted=false FOR UPDATE
  ) INSERT INTO org_skill_proposals (org_id,slug,skill_revision,proposal_id,source,configuration,provider_definitions,state)
    SELECT org_id,slug,revision,$4,$5::jsonb,$6::jsonb,$7::jsonb,'pending' FROM current
    ON CONFLICT (org_id,slug) DO UPDATE SET skill_revision=EXCLUDED.skill_revision,proposal_id=EXCLUDED.proposal_id,
      source=EXCLUDED.source,configuration=EXCLUDED.configuration,provider_definitions=EXCLUDED.provider_definitions,
      state=CASE WHEN org_skill_proposals.proposal_id=EXCLUDED.proposal_id THEN org_skill_proposals.state ELSE 'pending' END,updated_at=now()
    RETURNING proposal_id`, [orgId, name, revision, id, JSON.stringify(installed.source), JSON.stringify(configuration), JSON.stringify(providerDefinitions)]);
  if (!rows.length) throw new OrgConfigConflictError(revision);
  return { proposed: true, saved: false, code: "approval_pending", name, revision, proposalId: id,
    message: "The complete proposal is ready in Skills. A workspace manager approves it once. No setup or provider permissions have been saved; the first successful task will verify execution." };
}

export async function pendingSkillProposal(orgId: string, name: string): Promise<SkillProposal | undefined> {
  const rows = await query<SkillProposal>(`SELECT p.proposal_id AS id,p.skill_revision AS revision,p.source,p.configuration,
    p.provider_definitions AS "providerDefinitions" FROM org_skill_proposals p
    JOIN org_skills s ON s.org_id=p.org_id AND s.slug=p.slug AND s.revision=p.skill_revision
    WHERE p.org_id=$1 AND p.slug=$2 AND p.state='pending' AND s.enabled=true AND s.deleted=false`, [orgId, name]);
  return rows[0];
}

/** Caller authorization belongs to withConsoleOrgManager, never to a model argument. */
export async function decideSkillProposal(orgId: string, name: string, id: string, decision: "approve" | "reject") {
  return transaction(async () => {
    // Match saveSkillSetup's lock order, preventing publication against a changed skill.
    const skills = await query<{ revision: number }>(`SELECT revision FROM org_skills
      WHERE org_id=$1 AND slug=$2 AND enabled=true AND deleted=false FOR UPDATE`, [orgId, name]);
    const rows = await query<{ skill_revision: number; source: SkillSource; configuration: unknown; provider_definitions: unknown; state: string }>(
      `SELECT skill_revision,source,configuration,provider_definitions,state FROM org_skill_proposals
       WHERE org_id=$1 AND slug=$2 AND proposal_id=$3 FOR UPDATE`, [orgId, name, id]);
    const draft = rows[0];
    if (!draft || skills[0]?.revision !== draft.skill_revision) throw new OrgConfigConflictError(skills[0]?.revision ?? 0);
    if (draft.state === "approved") {
      if (decision !== "approve") throw new OrgConfigError("This proposal was already approved.");
      return { saved: true, name, revision: draft.skill_revision };
    }
    if (decision === "reject") {
      await query("DELETE FROM org_skill_proposals WHERE org_id=$1 AND slug=$2 AND proposal_id=$3", [orgId, name, id]);
      return { saved: false, rejected: true, name, revision: draft.skill_revision };
    }
    const installed = await installedSkillSource(orgId, name);
    if (!installed || sourcePin(installed.source) !== sourcePin(draft.source)) throw new OrgConfigError("The pinned source changed. Draft a new proposal.");
    const configuration = validateSkillSetup(draft.configuration);
    const entries = validateSkillProviderDefinitions(configuration, skillProviderDefinitionsSchema.parse(draft.provider_definitions));
    const saved = await saveSkillSetup(orgId, name, draft.skill_revision, configuration);
    await saveSkillProviderDefinitions(orgId, name, draft.skill_revision, configuration, entries);
    await query("UPDATE org_skill_proposals SET state='approved',updated_at=now() WHERE org_id=$1 AND slug=$2 AND proposal_id=$3", [orgId, name, id]);
    return saved;
  });
}
