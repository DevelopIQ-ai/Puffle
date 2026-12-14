import { query } from "@puffle/memory";
import type { GitPushLedger, GitPushRecord } from "./github-git.ts";

/**
 * The durable record of each approved push, in the tenant database. A push is
 * bound to its tool call and to the commit chosen when it was claimed.
 */
export function githubGitPushLedger(orgId: string, sessionId: string, callId: string): GitPushLedger {
  const key = [orgId, sessionId, callId];
  return {
    async find() {
      const [row] = await query<{ commit_sha: string; state: string; result: unknown }>(
        `SELECT commit_sha, state, result FROM github_git_pushes WHERE org_id = $1 AND session_id = $2 AND call_id = $3`,
        key
      );
      return row === undefined ? null : { commit: row.commit_sha, state: row.state === "sent" ? "sent" : "sending", result: row.result } as GitPushRecord;
    },
    async claim(push) {
      const claimed = await query<{ call_id: string }>(
        `INSERT INTO github_git_pushes (org_id, session_id, call_id, repository, branch, commit_sha, state)
         VALUES ($1, $2, $3, $4, $5, $6, 'sending')
         ON CONFLICT (org_id, session_id, call_id) DO NOTHING
         RETURNING call_id`,
        [...key, push.repository, push.branch, push.commit]
      );
      return claimed.length > 0;
    },
    async settle(result) {
      if (result === null) {
        await query(`DELETE FROM github_git_pushes WHERE org_id = $1 AND session_id = $2 AND call_id = $3 AND state = 'sending'`, key);
        return;
      }
      await query(
        `UPDATE github_git_pushes SET state = 'sent', result = $4::jsonb WHERE org_id = $1 AND session_id = $2 AND call_id = $3`,
        [...key, JSON.stringify(result)]
      );
    }
  };
}
