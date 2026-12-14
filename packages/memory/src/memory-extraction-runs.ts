import { randomUUID } from "node:crypto";
import { sessionOwnerIdentity } from "./control-plane";
import { packageOfPath, validateNoteContent } from "./packages";
import { redactSensitiveText, scanMemoryText, scanMemoryTextSync } from "./safety";
import { query, transaction } from "./db";

/**
 * The record of one memory extraction pass over one finished turn. The pass
 * itself runs after the reply and out of anyone's sight, so this row is the
 * only evidence a member has that memory ran, what it kept, and why it kept
 * nothing. Must run inside the tenant's database scope.
 */
export type MemoryExtractionStatus = "written" | "skipped" | "failed";

export interface MemoryExtractionRun {
  orgId: string;
  sessionId: string;
  turnId: string;
  status: MemoryExtractionStatus;
  gate: number | null;
  reason: string | null;
  written: string[];
  proposed: string[];
  refused: { path: string; detail: string }[];
  observedPluginSlugs: string[];
  eligibleSharedPluginSlugs: string[];
  seededPluginSlugs: string[];
  ranAt: Date;
}

interface RunRow {
  org_id: string;
  session_id: string;
  turn_id: string;
  status: MemoryExtractionStatus;
  gate: number | null;
  reason: string | null;
  written: string[];
  proposed: string[];
  refused: unknown;
  observed_plugin_slugs: string[];
  eligible_shared_plugin_slugs: string[];
  seeded_plugin_slugs: string[];
  ran_at: Date;
}

function refusals(value: unknown): { path: string; detail: string }[] {
  if (!Array.isArray(value)) return [];
  const out: { path: string; detail: string }[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const { path, detail } = entry as Record<string, unknown>;
    if (typeof path === "string" && typeof detail === "string") out.push({
      path: redactSensitiveText(path, true), detail: redactSensitiveText(detail, true)
    });
  }
  return out;
}

function fromRow(row: RunRow): MemoryExtractionRun {
  return {
    orgId: row.org_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    status: row.status,
    gate: row.gate,
    reason: row.reason,
    written: row.written,
    proposed: row.proposed,
    refused: refusals(row.refused),
    observedPluginSlugs: row.observed_plugin_slugs ?? [],
    eligibleSharedPluginSlugs: row.eligible_shared_plugin_slugs ?? [],
    seededPluginSlugs: row.seeded_plugin_slugs ?? [],
    ranAt: row.ran_at
  };
}

export async function recordMemoryExtractionRun(input: {
  orgId: string;
  sessionId: string;
  turnId: string;
  status: MemoryExtractionStatus;
  gate?: number;
  reason?: string;
  written?: string[];
  proposed?: string[];
  refused?: { path: string; detail: string }[];
  observedPluginSlugs?: string[];
  eligibleSharedPluginSlugs?: string[];
  seededPluginSlugs?: string[];
}): Promise<void> {
  await query(
    `INSERT INTO memory_extraction_runs
       (org_id, session_id, turn_id, status, gate, reason, written, proposed, refused, observed_plugin_slugs, eligible_shared_plugin_slugs, seeded_plugin_slugs, ran_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::text[], $9::jsonb, $10::text[], $11::text[], $12::text[], now())
     ON CONFLICT (org_id, session_id, turn_id) DO UPDATE SET
       status = EXCLUDED.status, gate = EXCLUDED.gate, reason = EXCLUDED.reason,
       written = EXCLUDED.written, proposed = EXCLUDED.proposed, refused = EXCLUDED.refused,
       observed_plugin_slugs = EXCLUDED.observed_plugin_slugs, eligible_shared_plugin_slugs = EXCLUDED.eligible_shared_plugin_slugs,
       seeded_plugin_slugs = EXCLUDED.seeded_plugin_slugs, ran_at = now()`,
    [
      input.orgId,
      input.sessionId,
      input.turnId,
      input.status,
      input.gate ?? null,
      input.reason === undefined ? null : input.reason.slice(0, 1000),
      input.written ?? [],
      input.proposed ?? [],
      JSON.stringify(refusals(input.refused)),
      input.observedPluginSlugs ?? [],
      input.eligibleSharedPluginSlugs ?? [],
      input.seededPluginSlugs ?? []
    ]
  );
}

/** The most recent passes for the org, newest first. `sessionId` narrows to one chat. */
export async function listMemoryExtractionRuns(orgId: string, limit = 20, sessionId?: string): Promise<MemoryExtractionRun[]> {
  const rows = await query<RunRow>(
    `SELECT * FROM memory_extraction_runs WHERE org_id = $1
       AND ($3::text IS NULL OR session_id = $3)
     ORDER BY ran_at DESC LIMIT $2`,
    [orgId, Math.max(1, Math.min(limit, 200)), sessionId ?? null]
  );
  return rows.map(fromRow);
}

export const MEMORY_EXTRACTION_MAX_ATTEMPTS = 3;

export interface MemoryExtractionActor {
  owner: string | null;
  speaker: string | null;
}

/** Internal execution journal, never included in extraction receipts. */
export interface MemoryExtractionPlan {
  version: 1;
  generation: number;
  kind: "original" | "plugin";
  sourceRunKeys: string[];
  edits: { path: string; content: string; reason: string; expectedRevision: number | null }[];
  completed: string[];
  refused: { path: string; detail: string }[];
  settled: boolean;
}

interface PlanRow extends RunRow {
  retry_plan: MemoryExtractionPlan | null;
}

function assertPlanShape(value: MemoryExtractionPlan): void {
  if (value.version !== 1 || !Number.isSafeInteger(value.generation) || value.generation < 0 ||
    !["original", "plugin"].includes(value.kind) || typeof value.settled !== "boolean" ||
    !Array.isArray(value.sourceRunKeys) || !value.sourceRunKeys.every(key => typeof key === "string") ||
    !Array.isArray(value.completed) || !value.completed.every(path => typeof path === "string") ||
    !Array.isArray(value.refused) || !value.refused.every(item => item && typeof item.path === "string" && typeof item.detail === "string") ||
    !Array.isArray(value.edits) || !value.edits.every(edit => edit && typeof edit.path === "string" && typeof edit.content === "string" &&
      typeof edit.reason === "string" && (edit.expectedRevision === null || (Number.isSafeInteger(edit.expectedRevision) && edit.expectedRevision > 0))) ||
    new Set(value.edits.map(edit => edit.path)).size !== value.edits.length ||
    (!value.settled && value.completed.some(path => !value.edits.some(edit => edit.path === path)))) {
    throw new Error("memory_extraction_plan_unsupported");
  }
}

async function assertPlanActor(claim: MemoryExtractionClaim): Promise<void> {
  const owner = await sessionOwnerIdentity(claim.sessionId);
  if (!claim.actor || owner?.tenantId !== claim.orgId || owner.principalId !== claim.actor.owner) {
    throw new Error("memory_extraction_actor_changed");
  }
}

/** Only the current claimant under its original actor can read private planned content. */
export async function memoryExtractionPlan(claim: MemoryExtractionClaim): Promise<MemoryExtractionPlan | null> {
  await assertPlanActor(claim);
  const rows = await query<PlanRow>(`SELECT * FROM memory_extraction_runs
    WHERE org_id = $1 AND session_id = $2 AND turn_id = $3 AND retry_token = $4 AND retry_after > now()
      AND retry_actor = $5::jsonb`,
  [claim.orgId, claim.sessionId, claim.turnId, claim.token, JSON.stringify(claim.actor)]);
  if (!rows[0]) throw new Error("memory_extraction_claim_lost");
  if (rows[0].retry_plan !== null) assertPlanShape(rows[0].retry_plan);
  return rows[0].retry_plan;
}

/** Append validated repair items, or start a new generation after the previous one settled. */
export async function freezeMemoryExtractionPlan(claim: MemoryExtractionClaim, plan: MemoryExtractionPlan): Promise<void> {
  const snapshot = JSON.parse(JSON.stringify(plan)) as MemoryExtractionPlan;
  assertPlanShape(snapshot);
  snapshot.refused = refusals(snapshot.refused);
  if (snapshot.settled) throw new Error("memory_extraction_plan_changed");
  await assertPlanActor(claim);
  for (const edit of snapshot.edits) {
    const pkg = packageOfPath(edit.path);
    if (!pkg || (pkg.kind === "user" && pkg.clerkUserId !== claim.actor?.speaker)) {
      throw new Error("memory_extraction_plan_not_mounted");
    }
    edit.content = `${redactSensitiveText(edit.content.replace(/\r\n/g, "\n"), true).replace(/\s+$/, "")}\n`;
    edit.reason = redactSensitiveText(edit.reason, true).slice(0, 200);
    if (validateNoteContent(edit.path, edit.content).length || !scanMemoryTextSync(edit.reason).ok || !(await scanMemoryText(edit.content)).ok) {
      throw new Error("memory_extraction_plan_validation_failed");
    }
  }
  if (snapshot.sourceRunKeys.length) {
    const sources = await query<{ run_key: string }>(`SELECT run_key FROM executor_runs
      WHERE org_id = $1 AND source_session_id = $2 AND source_turn_id = $3 AND run_key = ANY($4::text[])
        AND state = 'completed' AND source_speaker IS NOT DISTINCT FROM $5`,
    [claim.orgId, claim.sessionId, claim.turnId, snapshot.sourceRunKeys, claim.actor?.speaker]);
    if (sources.length !== new Set(snapshot.sourceRunKeys).size) throw new Error("memory_extraction_source_changed");
  }
  await checkpointMemoryExtraction(claim, async () => {
    const rows = await query<PlanRow>(`SELECT * FROM memory_extraction_runs
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3`, [claim.orgId, claim.sessionId, claim.turnId]);
    const previous = rows[0]?.retry_plan;
    if (previous && !previous.settled) {
      const prior = previous.edits;
      if (snapshot.generation !== previous.generation || snapshot.kind !== previous.kind ||
        JSON.stringify(snapshot.sourceRunKeys) !== JSON.stringify(previous.sourceRunKeys) ||
        JSON.stringify([...snapshot.completed].sort()) !== JSON.stringify([...previous.completed].sort()) ||
        snapshot.edits.length < prior.length || prior.some((edit, i) => edit.path !== snapshot.edits[i]?.path ||
          edit.content !== snapshot.edits[i]?.content || edit.reason !== snapshot.edits[i]?.reason ||
          edit.expectedRevision !== snapshot.edits[i]?.expectedRevision) ||
        snapshot.edits.slice(prior.length).some(edit => !previous.refused.some(refused => refused.path === edit.path))) {
        throw new Error("memory_extraction_plan_changed");
      }
    } else if (previous && (snapshot.generation !== previous.generation + 1 || snapshot.kind !== "plugin")) {
      throw new Error("memory_extraction_plan_changed");
    }
    await query(`UPDATE memory_extraction_runs SET retry_plan = $4::jsonb
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3`,
    [claim.orgId, claim.sessionId, claim.turnId, JSON.stringify(snapshot)]);
    return { written: [], proposed: [] };
  });
}

export interface MemoryExtractionClaim extends MemoryExtractionRun {
  token: string;
  actor: MemoryExtractionActor | null;
  originalSettled?: boolean;
  initial?: boolean;
}

interface RetryRow extends PlanRow {
  retry_token: string | null;
  retry_actor: MemoryExtractionActor | null;
}

/** Capture verified identity before any model work; legacy rows never gain a guessed actor. */
export async function claimMemoryExtractionRun(input: {
  orgId: string; sessionId: string; turnId: string; actor: MemoryExtractionActor | null;
  deferredPlugin?: boolean;
}): Promise<MemoryExtractionClaim | null> {
  const token = randomUUID();
  return transaction(async () => {
    const inserted = input.deferredPlugin ? [] : await query(`INSERT INTO memory_extraction_runs
      (org_id, session_id, turn_id, status, reason, retry_actor, retry_after)
      VALUES ($1, $2, $3, 'failed', 'extraction_pending', $4::jsonb, now())
      ON CONFLICT (org_id, session_id, turn_id) DO NOTHING RETURNING org_id`,
    [input.orgId, input.sessionId, input.turnId, input.actor === null ? null : JSON.stringify(input.actor)]);
    const [previous] = await query<RunRow>(`SELECT * FROM memory_extraction_runs
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3 FOR UPDATE`, [input.orgId, input.sessionId, input.turnId]);
    const rows = await query<RetryRow>(`UPDATE memory_extraction_runs
      SET status = 'failed', retry_attempts = retry_attempts + 1, retry_token = $4,
          retry_after = now() + interval '3 minutes', ran_at = now()
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3
        AND retry_attempts < $5
        AND ((status = 'failed' AND retry_after <= now())
          OR ($6 AND status IN ('written', 'skipped') AND retry_actor IS NOT NULL))
        AND (NOT $6 OR retry_actor IS NOT NULL)
        AND (NOT $6 OR EXISTS (
          SELECT 1 FROM executor_runs
          WHERE org_id = $1 AND source_session_id = $2 AND source_turn_id = $3
            AND state = 'completed' AND activity_candidates_extracted_at IS NULL
            AND jsonb_typeof(activity_candidates) = 'array' AND jsonb_array_length(activity_candidates) > 0
        ))
      RETURNING *`, [input.orgId, input.sessionId, input.turnId, token, MEMORY_EXTRACTION_MAX_ATTEMPTS, input.deferredPlugin ?? false]);
    const row = rows[0];
    return row ? { ...fromRow(row), token, actor: row.retry_actor, originalSettled: previous?.status !== "failed",
      initial: inserted.length > 0 } : null;
  });
}

/** No model calls inside this short transaction. A stale worker cannot commit learning. */
export async function checkpointMemoryExtraction<T extends { written: string[]; proposed: string[]; completed?: string[] }>(
  claim: MemoryExtractionClaim, work: () => Promise<T>
): Promise<T> {
  return transaction(async () => {
    const rows = await query<RunRow>(`SELECT * FROM memory_extraction_runs
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3
        AND retry_token = $4 AND retry_after > now() FOR UPDATE`,
    [claim.orgId, claim.sessionId, claim.turnId, claim.token]);
    if (!rows[0]) throw new Error("memory_extraction_claim_lost");
    const result = await work();
    await query(`UPDATE memory_extraction_runs SET written = $5::text[], proposed = $6::text[],
      retry_plan = CASE WHEN retry_plan IS NULL THEN NULL ELSE jsonb_set(retry_plan, '{completed}',
        (SELECT COALESCE(jsonb_agg(DISTINCT item), '[]'::jsonb)
         FROM jsonb_array_elements(COALESCE(retry_plan->'completed', '[]'::jsonb) || $7::jsonb) AS item)) END
      WHERE org_id = $1 AND session_id = $2 AND turn_id = $3 AND retry_token = $4`,
    [claim.orgId, claim.sessionId, claim.turnId, claim.token,
      [...new Set([...rows[0].written, ...result.written])], [...new Set([...rows[0].proposed, ...result.proposed])],
      JSON.stringify(result.completed ?? [...result.written, ...result.proposed])]);
    return result;
  });
}

/** Settle only the claimant's outcome; committed paths survive a failed or interrupted pass. */
export async function settleMemoryExtractionRun(
  claim: MemoryExtractionClaim,
  result: Omit<Parameters<typeof recordMemoryExtractionRun>[0], "orgId" | "sessionId" | "turnId">
): Promise<MemoryExtractionRun | null> {
  const rows = await query<RunRow>(`UPDATE memory_extraction_runs SET
      status = $5, gate = $6, reason = $7, refused = $8::jsonb,
      observed_plugin_slugs = $9::text[], eligible_shared_plugin_slugs = $10::text[], seeded_plugin_slugs = $11::text[],
      retry_token = NULL,
      retry_plan = CASE WHEN $5 <> 'failed' AND retry_plan IS NOT NULL
        THEN (retry_plan - 'edits' - 'refused') || '{"edits":[],"refused":[],"settled":true}'::jsonb ELSE retry_plan END,
      retry_after = CASE WHEN $5 = 'failed' AND retry_attempts < $12
        THEN now() + interval '1 minute' * power(5, retry_attempts - 1) ELSE NULL END,
      ran_at = now()
    WHERE org_id = $1 AND session_id = $2 AND turn_id = $3 AND retry_token = $4 AND retry_after > now()
      AND CASE WHEN $5 = 'failed' OR retry_plan IS NULL THEN true ELSE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(COALESCE(retry_plan->'edits', '[]'::jsonb)) AS step
        WHERE NOT COALESCE(retry_plan->'completed', '[]'::jsonb) ? (step->>'path')
      ) END
    RETURNING *`,
  [claim.orgId, claim.sessionId, claim.turnId, claim.token, result.status, result.gate ?? null,
    result.reason?.slice(0, 1000) ?? null, JSON.stringify(refusals(result.refused)), result.observedPluginSlugs ?? [],
    result.eligibleSharedPluginSlugs ?? [], result.seededPluginSlugs ?? [], MEMORY_EXTRACTION_MAX_ATTEMPTS]);
  return rows[0] ? fromRow(rows[0]) : null;
}

/** One due original turn per catch-up. Unknown historical actors are deliberately excluded. */
export async function pendingMemoryExtractionRun(orgId: string, sessionId?: string, excludeTurnId?: string): Promise<Omit<MemoryExtractionClaim, "token"> | null> {
  const rows = await query<RetryRow>(`SELECT * FROM memory_extraction_runs
    WHERE org_id = $1 AND status = 'failed' AND retry_actor IS NOT NULL
      AND retry_attempts < $4 AND retry_after <= now()
      AND ($2::text IS NULL OR session_id = $2) AND ($3::text IS NULL OR turn_id <> $3)
    ORDER BY retry_after, session_id, turn_id LIMIT 1`,
  [orgId, sessionId ?? null, excludeTurnId ?? null, MEMORY_EXTRACTION_MAX_ATTEMPTS]);
  const row = rows[0];
  return row ? { ...fromRow(row), actor: row.retry_actor } : null;
}
