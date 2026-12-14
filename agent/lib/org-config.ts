import { isDeepStrictEqual } from "node:util";
import { query, transaction } from "@puffle/memory";
import type { PoolClient } from "pg";
import { isValidSkillSlug, serializeSkillFile, skillFilePath } from "./org-skill-file.ts";
import { validateOrgConfigMarkdown, validateOrgConfigSkill } from "./org-config-safety.ts";
import { estimateTokens, ORG_INSTRUCTIONS_TOKEN_BUDGET, SKILLS_INDEX_TOKEN_BUDGET } from "./usage-estimates.ts";
import { externalSkillBody, skillIndexTokenCount } from "./org-skill-authorship.ts";
import { BUILT_IN_SKILL_SLUGS } from "./built-in-skills.ts";
import type { SkillSource } from "./skill-repositories.ts";
import { PROVIDER_PREPARATION_STALE_MINUTES } from "./skill-setup-contract.ts";

/**
 * An org's own agent config: the instructions block appended to the shared
 * prompt, and the skills only that org can load. Both are data rather than
 * code, so an org configures its puffle without a deploy, and neither can
 * reach another org because every statement here is keyed by the org the
 * runtime derived from a verified session.
 *
 * Every mutation is written inside a transaction that also records an immutable
 * history row. Revisions are sequential integers so edits can use optimistic
 * concurrency and bad changes can be rolled back without silent overwrites.
 */

/** Enough for a long house style, small enough that it cannot crowd out the turn. */
export const INSTRUCTIONS_LIMIT = 20_000;
export const SKILL_MARKDOWN_LIMIT = 20_000;
export const SKILL_DESCRIPTION_LIMIT = 300;
export const SKILLS_PER_ORG = 50;

export interface OrgSkill {
  slug: string;
  description: string;
  markdown: string;
  enabled: boolean;
  updatedAt: string;
  revision: number;
  tokens: number;
  /** Canonical path for the skill's generated, tenant-scoped virtual file. */
  path: string;
  /** Canonical SKILL.md contents generated from the row, never stored on disk. */
  content: string;
  source?: SkillSource;
  executable?: boolean;
}

export type OrgSkillSummary = Pick<OrgSkill, "slug" | "description" | "enabled" | "updatedAt">;

export interface OrgConfigHistoryEntry {
  id: number;
  configKind: "instructions" | "skill";
  skillSlug: string | null;
  action: string;
  actorId: string;
  revision: number;
  previousRevision: number | null;
  snapshot: unknown;
  createdAt: string;
}

export class OrgConfigError extends Error {}

export class OrgConfigConflictError extends Error {
  readonly currentRevision: number;
  constructor(currentRevision: number, message = "The configuration changed since you loaded it. Refresh and try again.") {
    super(message);
    this.currentRevision = currentRevision;
  }
}

const migratedOrgConfigs = new Map<string, Promise<void>>();

async function insertOrgConfigHistory(
  orgId: string,
  configKind: "instructions" | "skill",
  skillSlug: string | undefined,
  action: string,
  actorId: string,
  revision: number,
  previousRevision: number | undefined,
  snapshot: unknown
): Promise<void> {
  await query(
    `INSERT INTO org_config_history (org_id, config_kind, skill_slug, action, actor_id, revision, previous_revision, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [orgId, configKind, skillSlug ?? null, action, actorId, revision, previousRevision ?? null, JSON.stringify(snapshot)]
  );
}

export async function maybeBackfillOrgConfigHistory(orgId: string): Promise<void> {
  const existing = migratedOrgConfigs.get(orgId);
  if (existing !== undefined) return existing;
  const migration = backfillOrgConfigHistory(orgId).catch((cause) => {
    migratedOrgConfigs.delete(orgId);
    throw cause;
  });
  migratedOrgConfigs.set(orgId, migration);
  return migration;
}

async function backfillOrgConfigHistory(orgId: string): Promise<void> {
  // One read finds everything without history: the instructions when no
  // instructions history exists, and each skill with none of its own. A
  // workspace already migrated pays this one statement instead of a count
  // per skill.
  const pending = await query<{
    kind: "instructions" | "skill";
    slug: string | null;
    description: string | null;
    markdown: string;
    enabled: boolean | null;
    deleted: boolean | null;
    revision: number;
  }>(
    `SELECT * FROM (
       SELECT 'instructions' AS kind, NULL::text AS slug, NULL::text AS description, i.markdown,
              NULL::boolean AS enabled, NULL::boolean AS deleted, i.revision
         FROM org_instructions i
        WHERE i.org_id = $1
          AND NOT EXISTS (
            SELECT 1 FROM org_config_history h WHERE h.org_id = $1 AND h.config_kind = 'instructions'
          )
        LIMIT 1
     ) instructions
     UNION ALL
     SELECT 'skill', s.slug, s.description, s.markdown, s.enabled, s.deleted, s.revision
       FROM org_skills s
      WHERE s.org_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM org_config_history h
           WHERE h.org_id = $1 AND h.config_kind = 'skill' AND h.skill_slug = s.slug
        )`,
    [orgId]
  );

  for (const row of pending) {
    if (row.kind === "instructions") {
      const safety = await validateOrgConfigMarkdown(row.markdown, { classifier: false });
      const snapshot = safety.ok
        ? { markdown: row.markdown }
        : { markdown: "", quarantined: true, reason: "legacy instructions contained unsafe material" };
      await insertOrgConfigHistory(orgId, "instructions", undefined, "migration", "migration", row.revision, undefined, snapshot);
      continue;
    }
    const skill = {
      slug: row.slug ?? "",
      description: row.description ?? "",
      markdown: row.markdown,
      enabled: row.enabled === true,
      deleted: row.deleted === true
    };
    const safety = await validateOrgConfigSkill({ description: skill.description, markdown: skill.markdown }, { classifier: false });
    const snapshot = safety.ok
      ? { slug: skill.slug, description: skill.description, markdown: skill.markdown, enabled: skill.enabled, deleted: skill.deleted }
      : {
          slug: skill.slug,
          description: "",
          markdown: "",
          enabled: false,
          deleted: true,
          quarantined: true,
          reason: "legacy skill contained unsafe material"
        };
    await insertOrgConfigHistory(orgId, "skill", skill.slug, "migration", "migration", row.revision, undefined, snapshot);
  }
}

export function assertSkillSlug(slug: string): void {
  if (!isValidSkillSlug(slug)) {
    throw new OrgConfigError(
      "A skill name must be lowercase letters, digits, dashes or underscores, 1 to 64 characters."
    );
  }
}

/**
 * Keeps a workspace skill from taking the name of one of Puffle's own. The two
 * are announced and loaded separately, so a shared name would leave the model
 * to pick a body. Legacy rows saved before this check still apply: they are the
 * workspace's own writing, and the announcement says the workspace's is the one
 * that counts.
 */
function assertNotBuiltInSkillSlug(slug: string): void {
  if (BUILT_IN_SKILL_SLUGS.has(slug)) {
    throw new OrgConfigError(`${slug} is one of Puffle's own skills. Give this skill a different name.`);
  }
}

/**
 * The path a skill would have if it were a checked-in skill. It remains a
 * projection from tenant Postgres because runtime hosts are ephemeral.
 */
export function orgSkillPath(slug: string): string {
  assertSkillSlug(slug);
  return skillFilePath(slug);
}

/** Produces the canonical virtual SKILL.md representation for an org skill. */
export function serializeOrgSkill(skill: Pick<OrgSkill, "slug" | "description" | "markdown" | "source">): string {
  return serializeSkillFile({ ...skill, markdown: skill.source ? externalSkillBody(skill.markdown, skill.source) : skill.markdown });
}

function assertLength(field: string, value: string, limit: number): void {
  if (value.length > limit) {
    throw new OrgConfigError(`${field} must be at most ${limit} characters.`);
  }
}

/** Rejects content that could not be saved through the normal write path. */
async function assertSafeInstructions(markdown: string): Promise<void> {
  const safety = await validateOrgConfigMarkdown(markdown);
  if (!safety.ok) {
    throw new OrgConfigError(safety.issues.map((issue) => `${issue.field}:${issue.line}: ${issue.message}`).join("; "));
  }
}

/** Applies the normal write safety rules before an existing skill becomes active again. */
async function assertSafeSkill(skill: { description: string; markdown: string }): Promise<void> {
  const safety = await validateOrgConfigSkill(skill);
  if (!safety.ok) {
    throw new OrgConfigError(safety.issues.map((issue) => `${issue.field}:${issue.line}: ${issue.message}`).join("; "));
  }
}

async function recoverableInstructionsSnapshot(snapshot: unknown): Promise<{ markdown: string }> {
  if (snapshot && typeof snapshot === "object" && (snapshot as { quarantined?: unknown }).quarantined === true) {
    throw new OrgConfigError("Cannot roll back to a quarantined revision.");
  }
  if (!snapshot || typeof snapshot !== "object" || typeof (snapshot as { markdown?: unknown }).markdown !== "string") {
    throw new OrgConfigError("This historical instruction revision predates validation and cannot be restored safely.");
  }
  const recoverable = { markdown: (snapshot as { markdown: string }).markdown };
  try {
    await assertSafeInstructions(recoverable.markdown);
  } catch (cause) {
    throw new OrgConfigError(`Rollback snapshot is unsafe: ${(cause as Error).message}`);
  }
  return recoverable;
}

async function recoverableSkillSnapshot(snapshot: unknown): Promise<{
  slug: string;
  description: string;
  markdown: string;
  enabled: boolean;
  deleted: boolean;
}> {
  if (snapshot && typeof snapshot === "object" && (snapshot as { quarantined?: unknown }).quarantined === true) {
    throw new OrgConfigError("Cannot roll back to a quarantined revision.");
  }
  if (
    !snapshot ||
    typeof snapshot !== "object" ||
    typeof (snapshot as { slug?: unknown }).slug !== "string" ||
    typeof (snapshot as { description?: unknown }).description !== "string" ||
    typeof (snapshot as { markdown?: unknown }).markdown !== "string" ||
    typeof (snapshot as { enabled?: unknown }).enabled !== "boolean" ||
    typeof (snapshot as { deleted?: unknown }).deleted !== "boolean"
  ) {
    throw new OrgConfigError("This historical skill revision predates validation and cannot be restored safely.");
  }
  const recoverable = snapshot as {
    slug: string;
    description: string;
    markdown: string;
    enabled: boolean;
    deleted: boolean;
  };
  try {
    await assertSafeSkill(recoverable);
  } catch (cause) {
    throw new OrgConfigError(`Rollback snapshot is unsafe: ${(cause as Error).message}`);
  }
  return recoverable;
}
function skillFromRow(row: {
  slug: string;
  description: string;
  markdown: string;
  enabled: boolean;
  revision: number;
  updated_at: Date;
  source?: SkillSource | null;
  executable?: boolean;
}): OrgSkill {
  const base = {
    slug: row.slug,
    description: row.description,
    markdown: row.markdown,
    enabled: row.enabled,
    revision: row.revision,
    updatedAt: row.updated_at.toISOString(),
    tokens: estimateTokens(row.markdown),
    ...(row.source ? { source: row.source, executable: row.executable === true } : {})
  };
  return {
    ...base,
    path: orgSkillPath(base.slug),
    content: serializeOrgSkill(base)
  };
}

async function recordHistory(
  client: PoolClient,
  params: {
    orgId: string;
    configKind: "instructions" | "skill";
    skillSlug?: string;
    action: string;
    actorId: string;
    revision: number;
    previousRevision?: number;
    snapshot: unknown;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO org_config_history (org_id, config_kind, skill_slug, action, actor_id, revision, previous_revision, snapshot)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      params.orgId,
      params.configKind,
      params.skillSlug ?? null,
      params.action,
      params.actorId,
      params.revision,
      params.previousRevision ?? null,
      JSON.stringify(params.snapshot)
    ]
  );
}

/**
 * Rejects a skill write that would push the enabled skill index over its
 * announcement budget. Skill bodies are charged per session when they load,
 * so the size of a body never blocks enabling; what the save path guards is
 * that every enabled skill still fits in the name-and-description index the
 * turn announces. agent/instructions/org-skills.ts applies the same bound,
 * so this keeps broken states from reaching the database.
 */
async function assertSkillsIndexBudget(
  client: PoolClient,
  orgId: string,
  slug: string,
  description: string,
  enabled: boolean
): Promise<void> {
  const active = await client.query<{ slug: string; description: string }>(
    "SELECT slug, description FROM org_skills WHERE org_id = $1 AND deleted = false AND enabled = true",
    [orgId]
  );
  const currentTokens = skillIndexTokenCount(active.rows);
  const currentSkill = active.rows.find((row) => row.slug === slug);
  const currentSkillTokens = currentSkill
    ? skillIndexTokenCount([{ slug: currentSkill.slug, description: currentSkill.description }])
    : 0;
  const proposedTokens = enabled ? skillIndexTokenCount([{ slug, description }]) : 0;
  const nextTokens = currentTokens - currentSkillTokens + proposedTokens;

  if (nextTokens > Math.max(SKILLS_INDEX_TOKEN_BUDGET, currentTokens)) {
    throw new OrgConfigError(
      `Enabled skills would exceed the ${SKILLS_INDEX_TOKEN_BUDGET} token skill-index budget. Disable a skill or shorten a description first.`
    );
  }
}

/** The org's appended instructions, or null when they have been cleared. */
export async function orgInstructions(orgId: string): Promise<string | null> {
  await maybeBackfillOrgConfigHistory(orgId);
  const rows = await query<{ markdown: string }>(
    "SELECT markdown FROM org_instructions WHERE org_id = $1",
    [orgId]
  );
  const markdown = rows[0]?.markdown.trim();
  return markdown === undefined || markdown.length === 0 ? null : markdown;
}

/** Whether instructions exist, without loading their content into a metadata-only read. */
export async function orgInstructionsSaved(orgId: string): Promise<boolean> {
  await maybeBackfillOrgConfigHistory(orgId);
  const rows = await query<{ saved: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM org_instructions WHERE org_id = $1 AND length(trim(markdown)) > 0) AS saved",
    [orgId]
  );
  return rows[0]?.saved ?? false;
}

/** Full current instructions state, including the revision used for optimistic concurrency and a token estimate. */
export async function orgInstructionsState(orgId: string): Promise<{
  markdown: string;
  revision: number;
  tokens: number;
  tokenBudget: number;
}> {
  await maybeBackfillOrgConfigHistory(orgId);
  const rows = await query<{ markdown: string; revision: number }>(
    "SELECT markdown, revision FROM org_instructions WHERE org_id = $1",
    [orgId]
  );
  const markdown = rows[0]?.markdown ?? "";
  return { markdown, revision: rows[0]?.revision ?? 0, tokens: estimateTokens(markdown), tokenBudget: ORG_INSTRUCTIONS_TOKEN_BUDGET };
}

/**
 * Writes the org's instructions. Empty markdown clears them. The caller must
 * supply the `actor` and should pass `expectedRevision` to prevent silent
 * overwrites; if omitted, no revision check is performed.
 */
export async function saveOrgInstructions(
  orgId: string,
  markdown: string,
  actor: string,
  expectedRevision?: number
): Promise<void> {
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  assertLength("Instructions", markdown, INSTRUCTIONS_LIMIT);
  const safety = await validateOrgConfigMarkdown(markdown);
  if (!safety.ok) {
    throw new OrgConfigError(safety.issues.map((issue) => `${issue.field}:${issue.line}: ${issue.message}`).join("; "));
  }

  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:instructions:${orgId}`]);
    const current = await client.query<{ revision: number }>(
      "SELECT revision FROM org_instructions WHERE org_id = $1 FOR UPDATE",
      [orgId]
    );
    const currentRevision = current.rows[0]?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }

    const nextRevision = currentRevision + 1;
    const isCreate = current.rows.length === 0;
    const action = markdown === "" && !isCreate ? "clear" : isCreate ? "create" : "update";

    await client.query(
      `INSERT INTO org_instructions (org_id, markdown, revision, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id) DO UPDATE SET
         markdown = excluded.markdown,
         revision = excluded.revision,
         updated_at = now()`,
      [orgId, markdown, nextRevision]
    );

    await recordHistory(client, {
      orgId,
      configKind: "instructions",
      action,
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision === 0 ? undefined : currentRevision,
      snapshot: { markdown }
    });
  });
}

/**
 * Restores the org's instructions to a previous revision recorded in history.
 * The new current revision is current+1; the rolled-back content lives in a
 * fresh history entry so the history chain stays unbroken.
 */
export async function rollbackOrgInstructions(
  orgId: string,
  targetRevision: number,
  actor: string,
  expectedRevision?: number
): Promise<void> {
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:instructions:${orgId}`]);
    const current = await client.query<{ revision: number }>(
      "SELECT revision FROM org_instructions WHERE org_id = $1 FOR UPDATE",
      [orgId]
    );
    const currentRevision = current.rows[0]?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }
    if (currentRevision === 0) {
      throw new OrgConfigError("There are no instructions to roll back.");
    }

    const target = await client.query<{ snapshot: unknown; revision: number }>(
      `SELECT snapshot, revision FROM org_config_history
       WHERE org_id = $1 AND config_kind = 'instructions' AND revision = $2
       ORDER BY id DESC LIMIT 1`,
      [orgId, targetRevision]
    );
    if (target.rows[0] === undefined) {
      throw new OrgConfigError(`Revision ${targetRevision} not found in instructions history.`);
    }
    const snapshot = await recoverableInstructionsSnapshot(target.rows[0].snapshot);
    const nextRevision = currentRevision + 1;

    await client.query(
      `INSERT INTO org_instructions (org_id, markdown, revision, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id) DO UPDATE SET
         markdown = excluded.markdown,
         revision = excluded.revision,
         updated_at = now()`,
      [orgId, snapshot.markdown, nextRevision]
    );

    await recordHistory(client, {
      orgId,
      configKind: "instructions",
      action: "rollback",
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision,
      snapshot: { ...snapshot, targetRevision }
    });
  });
}

export async function listOrgSkills(orgId: string): Promise<OrgSkill[]> {
  await maybeBackfillOrgConfigHistory(orgId);
  const rows = await query<{
    slug: string;
    description: string;
    markdown: string;
    enabled: boolean;
    revision: number;
    updated_at: Date;
    source?: SkillSource | null;
    executable?: boolean;
  }>(
    `SELECT slug, description, markdown, enabled, revision, updated_at,
       (SELECT source FROM org_skill_sources src WHERE src.org_id=org_skills.org_id AND src.slug=org_skills.slug ORDER BY skill_revision DESC LIMIT 1) AS source,
       EXISTS (SELECT 1 FROM org_skill_sources src WHERE src.org_id=org_skills.org_id AND src.slug=org_skills.slug AND src.skill_revision=org_skills.revision) AS executable
     FROM org_skills
     WHERE org_id = $1 AND deleted = false ORDER BY slug`,
    [orgId]
  );
  return rows.map(skillFromRow);
}

/** Skill metadata for capability reads that do not ask for full markdown. */
export async function listOrgSkillSummaries(orgId: string): Promise<OrgSkillSummary[]> {
  await maybeBackfillOrgConfigHistory(orgId);
  const rows = await query<{
    slug: string;
    description: string;
    enabled: boolean;
    updated_at: Date;
  }>(
    `SELECT slug, description, enabled, updated_at FROM org_skills
     WHERE org_id = $1 AND deleted = false ORDER BY slug`,
    [orgId]
  );
  return rows.map((row) => ({
    slug: row.slug,
    description: row.description,
    enabled: row.enabled,
    updatedAt: row.updated_at.toISOString()
  }));
}

/** The enabled skills a turn advertises: names and descriptions only, every turn. */
export async function enabledOrgSkillSummaries(orgId: string): Promise<OrgSkillSummary[]> {
  return (await listOrgSkillSummaries(orgId)).filter((skill) => skill.enabled);
}

/** The enabled skills a turn should advertise, which is what the resolver reads. */
export async function enabledOrgSkills(orgId: string): Promise<OrgSkill[]> {
  return (await listOrgSkills(orgId)).filter((skill) => skill.enabled);
}

/**
 * Active skill count. Used by the save path to enforce the per-org limit and by
 * tests that prove concurrent inserts cannot exceed it.
 */
export async function activeOrgSkillCount(orgId: string): Promise<number> {
  const rows = await query<{ count: string }>(
    "SELECT count(*)::text AS count FROM org_skills WHERE org_id = $1 AND deleted = false",
    [orgId]
  );
  return Number(rows[0]?.count ?? "0");
}

/**
 * Creates or updates a skill. An update is identified by slug match and writes
 * a new revision. Passing `expectedRevision` turns on optimistic concurrency;
 * a mismatch throws `OrgConfigConflictError`.
 */
export async function saveOrgSkill(
  orgId: string,
  skill: { slug: string; description: string; markdown: string; enabled: boolean },
  actor: string,
  expectedRevision?: number,
  creation?: { sessionId: string; callId: string },
  importedSource?: SkillSource
): Promise<void> {
  if (creation !== undefined && (expectedRevision !== 0 || !creation.sessionId || !creation.callId)) {
    throw new OrgConfigError("Skill creation requires a session, a call id, and revision zero.");
  }
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  assertSkillSlug(skill.slug);
  assertNotBuiltInSkillSlug(skill.slug);
  assertLength("A skill description", skill.description, SKILL_DESCRIPTION_LIMIT);
  assertLength("A skill body", skill.markdown, SKILL_MARKDOWN_LIMIT);
  if (skill.description.trim().length === 0) {
    throw new OrgConfigError("A skill needs a description: it is how the model decides to load it.");
  }
  if (skill.markdown.trim().length === 0) {
    throw new OrgConfigError("A skill needs a body.");
  }
  // Third-party pinned documents discuss credentials as documentation; the
  // imported bar still blocks a value shaped like a live secret.
  const safety = await validateOrgConfigSkill(skill, { imported: importedSource !== undefined });
  if (!safety.ok) {
    throw new OrgConfigError(safety.issues.map((issue) => `${issue.field}:${issue.line}: ${issue.message}`).join("; "));
  }

  await transaction(async (client) => {
    // A per-org advisory lock serializes skill-count checks so concurrent saves cannot exceed the limit.
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:skills:${orgId}`]);

    if (creation !== undefined) {
      const previous = await client.query<{ snapshot: Record<string, unknown>; actor_id: string }>(
        `SELECT snapshot, actor_id FROM org_config_history
         WHERE org_id = $1 AND config_kind = 'skill' AND action = 'create'
           AND snapshot @> $2::jsonb LIMIT 1`,
        [orgId, JSON.stringify({ creation })]
      );
      const receipt = previous.rows[0];
      if (receipt !== undefined) {
        if (receipt.actor_id !== actor || receipt.snapshot.slug !== skill.slug
          || receipt.snapshot.description !== skill.description || receipt.snapshot.markdown !== skill.markdown
          || receipt.snapshot.enabled !== skill.enabled || !isDeepStrictEqual(receipt.snapshot.importedSource, importedSource)) {
          throw new OrgConfigError("This skill creation call was already used with different content.");
        }
        return;
      }
    }

    const existing = await client.query<{
      slug: string;
      revision: number;
      deleted: boolean;
      description: string;
      markdown: string;
      enabled: boolean;
    }>(
      "SELECT slug, revision, deleted, description, markdown, enabled FROM org_skills WHERE org_id = $1 AND slug = $2 FOR UPDATE",
      [orgId, skill.slug]
    );

    const row = existing.rows[0];
    const currentRevision = row?.revision ?? 0;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }

    if (row === undefined || row.deleted) {
      const countResult = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM org_skills WHERE org_id = $1 AND deleted = false",
        [orgId]
      );
      const activeCount = Number(countResult.rows[0]?.count ?? "0");
      // Restoring a deleted skill adds one to the active count the same way creating a new one does.
      if (activeCount >= SKILLS_PER_ORG) {
        throw new OrgConfigError(`An org can have at most ${SKILLS_PER_ORG} active skills.`);
      }
    }

    await assertSkillsIndexBudget(client, orgId, skill.slug, skill.description, skill.enabled);

    const nextRevision = currentRevision + 1;
    const action = row === undefined ? "create" : row.deleted ? "restore" : "update";
    const snapshot = {
      slug: skill.slug,
      description: skill.description,
      markdown: skill.markdown,
      enabled: skill.enabled,
      deleted: false,
      ...(creation === undefined ? {} : { creation }),
      ...(importedSource === undefined ? {} : { importedSource })
    };

    await client.query(
      `INSERT INTO org_skills (org_id, slug, description, markdown, enabled, revision, deleted, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, false, now())
       ON CONFLICT (org_id, slug) DO UPDATE SET
         description = excluded.description,
         markdown = excluded.markdown,
         enabled = excluded.enabled,
         revision = excluded.revision,
         deleted = false,
         updated_at = now()`,
      [orgId, skill.slug, skill.description, skill.markdown, skill.enabled, nextRevision]
    );

    if (importedSource) {
      await client.query(`INSERT INTO org_skill_sources (org_id, slug, skill_revision, source) VALUES ($1, $2, $3, $4::jsonb)`,
        [orgId, skill.slug, nextRevision, JSON.stringify(importedSource)]);
    }

    await recordHistory(client, {
      orgId,
      configKind: "skill",
      skillSlug: skill.slug,
      action,
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision === 0 ? undefined : currentRevision,
      snapshot
    });
  });
}

/** Changes availability without resaving or reclassifying the trusted content. */
export async function setOrgSkillEnabled(orgId: string, slug: string, enabled: boolean, actor: string, expectedRevision: number): Promise<void> {
  assertSkillSlug(slug);
  assertNotBuiltInSkillSlug(slug);
  if (!Number.isInteger(expectedRevision) || expectedRevision < 1) throw new OrgConfigError("expectedRevision must be a positive integer.");
  await maybeBackfillOrgConfigHistory(orgId);
  await transaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:skills:${orgId}`]);
    const current = await client.query<{ description: string; markdown: string; enabled: boolean; revision: number; deleted: boolean }>(
      "SELECT description,markdown,enabled,revision,deleted FROM org_skills WHERE org_id=$1 AND slug=$2 FOR UPDATE", [orgId, slug]);
    const row = current.rows[0];
    if (!row || row.deleted) throw new OrgConfigError("That skill is not active.");
    if (row.revision !== expectedRevision) throw new OrgConfigConflictError(row.revision);
    if (row.enabled === enabled) return;
    await assertSkillsIndexBudget(client, orgId, slug, row.description, enabled);
    const nextRevision = row.revision + 1;
    const source = await client.query<{ source: SkillSource }>(
      "SELECT source FROM org_skill_sources WHERE org_id=$1 AND slug=$2 AND skill_revision=$3", [orgId, slug, row.revision]);
    // Keep the same provider rows so a revocation waiting on their locks follows
    // the updated tuples, rather than missing a copied credential revision.
    await client.query("SELECT 1 FROM org_skill_setups WHERE org_id=$1 AND slug=$2 FOR UPDATE", [orgId, slug]);
    const providers = await client.query<{ state: string; active: boolean }>(`SELECT state,
      (started_at IS NOT NULL AND started_at > now() - ($4 * interval '1 minute')) AS active
      FROM org_skill_providers WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 FOR UPDATE`,
    [orgId, slug, row.revision, PROVIDER_PREPARATION_STALE_MINUTES]);
    if (providers.rows.some(provider => provider.state === "preparing" && provider.active)) {
      throw new OrgConfigError("Provider setup is still running. Wait for it to finish, then try changing this skill's availability again.");
    }
    // Expired claims no longer protect a worker. Preserve the attempt count,
    // including an exhausted final attempt, while allowing availability changes.
    await client.query(`UPDATE org_skill_providers SET state='failed',last_code='interrupted',
      last_message='Provider setup was interrupted. Check its saved definition before retrying.',started_at=NULL,updated_at=now()
      WHERE org_id=$1 AND slug=$2 AND skill_revision=$3 AND state='preparing'`, [orgId, slug, row.revision]);
    await client.query("UPDATE org_skills SET enabled=$3,revision=$4,updated_at=now() WHERE org_id=$1 AND slug=$2", [orgId, slug, enabled, nextRevision]);
    await client.query(`INSERT INTO org_skill_sources (org_id,slug,skill_revision,source)
      SELECT org_id,slug,$4,source FROM org_skill_sources WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, slug, row.revision, nextRevision]);
    await client.query(`UPDATE org_skill_setups SET skill_revision=$4,updated_at=now()
      WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, slug, row.revision, nextRevision]);
    await client.query(`UPDATE org_skill_providers SET skill_revision=$4,updated_at=now()
      WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, slug, row.revision, nextRevision]);
    await client.query(`UPDATE org_skill_setup_checks SET skill_revision=$4
      WHERE org_id=$1 AND slug=$2 AND skill_revision=$3`, [orgId, slug, row.revision, nextRevision]);
    await recordHistory(client, { orgId, configKind: "skill", skillSlug: slug, action: enabled ? "enable" : "disable", actorId: actor,
      revision: nextRevision, previousRevision: row.revision, snapshot: { slug, description: row.description, markdown: row.markdown, enabled, deleted: false,
        ...(source.rows[0] ? { importedSource: source.rows[0].source } : {}) } });
  });
}

/** Soft-deletes a skill and writes a delete history entry. Soft-deleted skills do not run and stay recoverable. */
export async function deleteOrgSkill(
  orgId: string,
  slug: string,
  actor: string,
  expectedRevision?: number
): Promise<void> {
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  assertSkillSlug(slug);
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:skills:${orgId}`]);

    const existing = await client.query<{
      revision: number;
      deleted: boolean;
      description: string;
      markdown: string;
    }>(
      "SELECT revision, deleted, description, markdown FROM org_skills WHERE org_id = $1 AND slug = $2 FOR UPDATE",
      [orgId, slug]
    );
    if (existing.rows[0] === undefined) {
      throw new OrgConfigError(`Skill ${slug} not found.`);
    }
    if (existing.rows[0].deleted) {
      throw new OrgConfigError(`Skill ${slug} is already deleted.`);
    }

    const currentRevision = existing.rows[0].revision;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }
    const nextRevision = currentRevision + 1;
    const { description, markdown } = existing.rows[0];

    await client.query(
      `UPDATE org_skills SET deleted = true, enabled = false, revision = $1, updated_at = now()
       WHERE org_id = $2 AND slug = $3`,
      [nextRevision, orgId, slug]
    );

    await recordHistory(client, {
      orgId,
      configKind: "skill",
      skillSlug: slug,
      action: "delete",
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision,
      snapshot: { slug, description, markdown, deleted: true, enabled: false }
    });
  });
}

/** Restores a previously soft-deleted skill. It does not change the slug or content. */
export async function restoreOrgSkill(
  orgId: string,
  slug: string,
  actor: string,
  expectedRevision?: number
): Promise<void> {
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  assertSkillSlug(slug);
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:skills:${orgId}`]);

    const existing = await client.query<{
      revision: number;
      deleted: boolean;
      description: string;
      markdown: string;
    }>(
      "SELECT revision, deleted, description, markdown FROM org_skills WHERE org_id = $1 AND slug = $2 FOR UPDATE",
      [orgId, slug]
    );
    if (existing.rows[0] === undefined) {
      throw new OrgConfigError(`Skill ${slug} not found.`);
    }
    if (!existing.rows[0].deleted) {
      throw new OrgConfigError(`Skill ${slug} is already active.`);
    }

    const currentRevision = existing.rows[0].revision;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }
    const nextRevision = currentRevision + 1;
    const { description, markdown } = existing.rows[0];
    // A restored skill that was imported keeps its third-party document bar:
    // the source row for its pinned revision survives the delete.
    const sourceRow = await client.query(
      `SELECT 1 FROM org_skill_sources WHERE org_id = $1 AND slug = $2 AND skill_revision = $3 LIMIT 1`,
      [orgId, slug, currentRevision]
    );
    const safety = await validateOrgConfigSkill({ description, markdown }, { imported: sourceRow.rows.length > 0 });
    if (!safety.ok) {
      throw new OrgConfigError(
        `Restored skill content is unsafe: ${safety.issues.map((issue) => `${issue.field}:${issue.line}: ${issue.message}`).join("; ")}`
      );
    }

    const countResult = await client.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM org_skills WHERE org_id = $1 AND deleted = false",
      [orgId]
    );
    const activeCount = Number(countResult.rows[0]?.count ?? "0");
    if (activeCount >= SKILLS_PER_ORG) {
      throw new OrgConfigError(`An org can have at most ${SKILLS_PER_ORG} active skills.`);
    }

    await assertSkillsIndexBudget(client, orgId, slug, description, true);

    await client.query(
      `UPDATE org_skills SET deleted = false, enabled = true, revision = $1, updated_at = now()
       WHERE org_id = $2 AND slug = $3`,
      [nextRevision, orgId, slug]
    );

    await recordHistory(client, {
      orgId,
      configKind: "skill",
      skillSlug: slug,
      action: "restore",
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision,
      snapshot: { slug, description, markdown, enabled: true, deleted: false }
    });
  });
}

/** Rolls a skill back to a previous revision's snapshot. */
export async function rollbackOrgSkill(
  orgId: string,
  slug: string,
  targetRevision: number,
  actor: string,
  expectedRevision?: number
): Promise<void> {
  await maybeBackfillOrgConfigHistory(orgId);
  if (expectedRevision !== undefined && !Number.isInteger(expectedRevision)) {
    throw new OrgConfigError("expectedRevision must be an integer.");
  }
  assertSkillSlug(slug);
  await transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1), 0)", [`org:skills:${orgId}`]);

    const existing = await client.query<{ revision: number; deleted: boolean }>(
      "SELECT revision, deleted FROM org_skills WHERE org_id = $1 AND slug = $2 FOR UPDATE",
      [orgId, slug]
    );
    if (existing.rows[0] === undefined) {
      throw new OrgConfigError(`Skill ${slug} not found.`);
    }

    const target = await client.query<{ snapshot: unknown; revision: number }>(
      `SELECT snapshot, revision FROM org_config_history
       WHERE org_id = $1 AND config_kind = 'skill' AND skill_slug = $2 AND revision = $3
       ORDER BY id DESC LIMIT 1`,
      [orgId, slug, targetRevision]
    );
    if (target.rows[0] === undefined) {
      throw new OrgConfigError(`Revision ${targetRevision} not found for skill ${slug}.`);
    }
    const snapshot = await recoverableSkillSnapshot(target.rows[0].snapshot);
    const currentRevision = existing.rows[0].revision;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new OrgConfigConflictError(currentRevision);
    }
    const nextRevision = currentRevision + 1;

    if (existing.rows[0].deleted && !snapshot.deleted) {
      const countResult = await client.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM org_skills WHERE org_id = $1 AND deleted = false",
        [orgId]
      );
      const activeCount = Number(countResult.rows[0]?.count ?? "0");
      if (activeCount >= SKILLS_PER_ORG) {
        throw new OrgConfigError(`An org can have at most ${SKILLS_PER_ORG} active skills.`);
      }
    }

    if (!snapshot.deleted) {
      await assertSkillsIndexBudget(client, orgId, slug, snapshot.description, snapshot.enabled);
    }

    await client.query(
      `INSERT INTO org_skills (org_id, slug, description, markdown, enabled, revision, deleted, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (org_id, slug) DO UPDATE SET
         description = excluded.description,
         markdown = excluded.markdown,
         enabled = excluded.enabled,
         revision = excluded.revision,
         deleted = excluded.deleted,
         updated_at = now()`,
      [
        orgId,
        slug,
        snapshot.description,
        snapshot.markdown,
        snapshot.enabled,
        nextRevision,
        snapshot.deleted
      ]
    );

    await recordHistory(client, {
      orgId,
      configKind: "skill",
      skillSlug: slug,
      action: "rollback",
      actorId: actor,
      revision: nextRevision,
      previousRevision: currentRevision,
      snapshot: { ...snapshot, targetRevision }
    });
  });
}

/**
 * History of org configuration changes, newest first. When `configKind` is
 * 'skill', an optional `skillSlug` filters the skill's history.
 */
export async function listOrgConfigHistory(
  orgId: string,
  configKind: "instructions" | "skill",
  skillSlug?: string,
  options: { revision?: number; limit?: number } = {}
): Promise<OrgConfigHistoryEntry[]> {
  const rows = await query<{
    id: number;
    config_kind: string;
    skill_slug: string | null;
    action: string;
    actor_id: string;
    revision: number;
    previous_revision: number | null;
    snapshot: unknown;
    created_at: Date;
  }>(
    `SELECT id, config_kind, skill_slug, action, actor_id, revision, previous_revision, snapshot, created_at
     FROM org_config_history
     WHERE org_id = $1 AND config_kind = $2 AND ($3::text IS NULL OR skill_slug = $3)
       AND ($4::integer IS NULL OR revision = $4)
     ORDER BY id DESC LIMIT $5`,
    [orgId, configKind, skillSlug ?? null, options.revision ?? null, options.limit ?? null]
  );
  return rows.map((row) => ({
    id: row.id,
    configKind: row.config_kind as "instructions" | "skill",
    skillSlug: row.skill_slug,
    action: row.action,
    actorId: row.actor_id,
    revision: row.revision,
    previousRevision: row.previous_revision,
    snapshot: row.snapshot,
    createdAt: row.created_at.toISOString()
  }));
}
