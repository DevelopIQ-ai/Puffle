// No imports: edition.selfhost.ts reads this while db.ts is still loading.
/**
 * When each session computer was last used, shared by every process that can
 * hold it. Self-host has no billing periods to carry this, so the console and
 * the agent read and write it here before putting a computer to sleep.
 */
export const COMPUTE_ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS compute_activity (
  org_id TEXT NOT NULL,
  compute_key TEXT NOT NULL,
  open BOOLEAN NOT NULL,
  last_activity_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (org_id, compute_key)
);
`;
