import { CHAT_KEY_SQL, markSessionOwnerOnly, sessionOwnerIdentities, TERMINAL_TURN_PROJECTION_VERSION, transaction } from "@puffle/memory";

interface HistoryHead {
  session_id: string;
  principal_id: string;
  prior_session_ids: unknown;
  prior_session_run_sequences: unknown;
  run_sequence: string;
  transcript_projection_version: number | null;
  first_run: Date;
}

const sessionIdPattern = /^[a-zA-Z0-9_:-]{1,128}$/;
const principal = (id: string) => id.replace(/^clerk:/u, "");

/** Correlated with console_chats c, keeping ordinary history reads to one query. */
export const AUTOMATION_CHAT_HISTORY_GAP_SQL = `EXISTS (
  SELECT 1 FROM automation_definition_runs active
  JOIN automation_definition_runs prior ON prior.org_id=active.org_id AND prior.agent_id=active.agent_id
  JOIN console_chats previous ON previous.org_id=prior.org_id AND previous.session_id=prior.session_id
  WHERE active.org_id=c.org_id AND active.session_id=c.session_id
    AND previous.environment=c.environment AND previous.session_id<>c.session_id
    AND regexp_replace(previous.principal_id,'^clerk:','')=regexp_replace(c.principal_id,'^clerk:','')
    AND prior.created_at<active.created_at AND NOT c.prior_session_ids ? previous.session_id
)`;

/**
 * A normal trigger can receive a fresh Eve session after the previous one
 * fails, without carrying a recovery checkpoint. The run ledger still names
 * every session. Restore only those proven links, without moving or deleting
 * messages, chat records, attachments, goals, or work.
 */
export async function restoreAutomationChatLineage(orgId: string, sessionId: string, environment: string): Promise<void> {
  await transaction(async client => {
    const { rows } = await client.query<HistoryHead>(
      `WITH target AS (
         SELECT min(agent_id) AS agent_id,min(created_at) AS first_run
           FROM automation_definition_runs WHERE org_id=$1 AND session_id=$2
          HAVING count(DISTINCT agent_id)=1
       ), sessions AS (
         SELECT r.session_id,min(r.created_at) AS first_run
           FROM automation_definition_runs r,target t
          WHERE r.org_id=$1 AND r.agent_id=t.agent_id AND r.session_id IS NOT NULL
          GROUP BY r.session_id HAVING min(r.created_at)<=(SELECT first_run FROM target)
       )
       SELECT c.session_id,c.principal_id,c.prior_session_ids,c.prior_session_run_sequences,
              c.run_sequence,c.transcript_projection_version,s.first_run
         FROM console_chats c JOIN sessions s ON s.session_id=c.session_id
         JOIN console_chats current ON current.org_id=c.org_id AND current.session_id=$2
        WHERE c.org_id=$1 AND c.environment=$3 AND current.environment=$3
          AND c.principal_id IS NOT NULL AND current.principal_id IS NOT NULL
          AND regexp_replace(c.principal_id,'^clerk:','')=regexp_replace(current.principal_id,'^clerk:','')
          AND NOT EXISTS (SELECT 1 FROM automation_definition_runs other,target t
            WHERE other.org_id=$1 AND other.session_id=c.session_id AND other.agent_id<>t.agent_id)
          AND EXISTS (SELECT 1 FROM console_chats missing JOIN sessions ms ON ms.session_id=missing.session_id
            WHERE missing.org_id=$1 AND missing.environment=$3 AND missing.session_id<>$2
              AND regexp_replace(missing.principal_id,'^clerk:','')=regexp_replace(current.principal_id,'^clerk:','')
              AND NOT current.prior_session_ids ? missing.session_id)
        ORDER BY c.session_id FOR UPDATE OF c`,
      [orgId, sessionId, environment]
    );
    const current = rows.find(row => row.session_id === sessionId);
    if (!current || rows.length < 2) return;
    rows.sort((a, b) => a.first_run.getTime() - b.first_run.getTime() || a.session_id.localeCompare(b.session_id));
    // Equal first-run times do not establish which session came first.
    if (rows.some((row, index) => index > 0 && row.first_run.getTime() === rows[index - 1]!.first_run.getTime())) return;
    const bounds = new Map<string, number>();
    let liveStorage = true;
    for (const row of rows) {
      if (!Array.isArray(row.prior_session_ids)
        || !row.prior_session_ids.every((id): id is string => typeof id === "string" && sessionIdPattern.test(id))) return;
      const ids = [...row.prior_session_ids, row.session_id];
      if (new Set(ids).size !== ids.length) return;
      const sequences = row.prior_session_run_sequences;
      const versioned = row.transcript_projection_version === TERMINAL_TURN_PROJECTION_VERSION;
      if (versioned && (!Array.isArray(sequences) || sequences.length !== ids.length - 1
        || !sequences.every(value => Number.isSafeInteger(value) && value >= -1))) return;
      liveStorage &&= versioned;
      const values: number[] = versioned ? [...sequences as number[], Number(row.run_sequence)] : ids.map(() => -1);
      if (values.some(value => !Number.isSafeInteger(value) || value < -1)) return;
      ids.forEach((id, index) => bounds.set(id, Math.max(bounds.get(id) ?? -1, values[index]!)));
    }
    const ids = [...bounds.keys()];
    if (ids.at(-1) !== sessionId) return;
    const positions = new Map(ids.map((id, index) => [id, index]));
    // Every existing lineage must stay in its original order.
    if (rows.some(row => {
      const sourceIds = [...row.prior_session_ids as string[], row.session_id];
      return sourceIds.some((id, index) => index > 0 && positions.get(id)! <= positions.get(sourceIds[index - 1]!)!);
    })) return;
    const owners = await sessionOwnerIdentities(ids);
    if (owners.length !== ids.length || owners.some(owner => owner.tenantId !== orgId
      || owner.principalId === null || principal(owner.principalId) !== principal(current.principal_id))) return;
    const revoked = await client.query(`SELECT 1 FROM transcript_turn_projection_revocations
      WHERE org_id=$1 AND environment=$2 AND source_session_id=ANY($3::text[]) LIMIT 1`, [orgId, environment, ids]);
    if (revoked.rows.length > 0) return;
    // Linking makes the earlier sessions' history readable through this one.
    // If any of them read its owner's private content, this session must be
    // private to that owner before the link is written, or nothing is linked.
    if (owners.some(owner => owner.ownerOnly && owner.sessionId !== sessionId)
      && !owners.some(owner => owner.ownerOnly && owner.sessionId === sessionId)
      && !await markSessionOwnerOnly(sessionId, orgId)) return;
    const priors = ids.slice(0, -1);
    // The chat key is pinned from the lineage before this rewrite, so the
    // chat's log keeps its identity. The restored sessions' stored turns are
    // copied into that log by the next read, which dedupes what it has.
    const updated = await client.query<{ chat_key: string }>(`UPDATE console_chats SET prior_session_ids=$3::jsonb,
      prior_session_run_sequences=$4::jsonb,transcript_projection_version=$5,
      transcript_recovery_due_at=now(),chat_key=${CHAT_KEY_SQL}
      WHERE org_id=$1 AND session_id=$2 AND environment=$6 RETURNING chat_key`,
    [orgId, sessionId, JSON.stringify(priors), JSON.stringify(liveStorage ? priors.map(id => bounds.get(id)) : []),
      liveStorage ? TERMINAL_TURN_PROJECTION_VERSION : null, environment]);
    const chatKey = updated.rows[0]?.chat_key;
    if (chatKey !== undefined) {
      await client.query(`UPDATE chat_logs SET backfilled_at=NULL,updated_at=now()
        WHERE org_id=$1 AND environment=$2 AND chat_key=$3`, [orgId, environment, chatKey]);
    }
  });
}
