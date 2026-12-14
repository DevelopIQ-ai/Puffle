import { query } from "./db";

export type MemberOnboardingStep = "github" | "slack";

export interface MemberOnboardingProgress {
  completedSteps: MemberOnboardingStep[];
}

export function isMemberOnboardingStep(value: unknown): value is MemberOnboardingStep {
  return value === "github" || value === "slack";
}

export async function memberOnboardingProgress(
  orgId: string,
  principalId: string
): Promise<MemberOnboardingProgress> {
  const rows = await query<{ step_id: MemberOnboardingStep }>(
    `SELECT step_id
       FROM member_onboarding_steps
      WHERE org_id = $1 AND principal_id = $2
      ORDER BY step_id ASC`,
    [orgId, principalId]
  );
  return { completedSteps: rows.map((row) => row.step_id) };
}

export async function completeMemberOnboardingStep(
  orgId: string,
  principalId: string,
  step: MemberOnboardingStep
): Promise<MemberOnboardingProgress> {
  await query(
    `INSERT INTO member_onboarding_steps (org_id, principal_id, step_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id, principal_id, step_id) DO NOTHING`,
    [orgId, principalId, step]
  );
  return memberOnboardingProgress(orgId, principalId);
}

/** The first-run tips one member has closed in one workspace. */
export async function memberTourHints(orgId: string, principalId: string): Promise<string[]> {
  const rows = await query<{ hint_id: string }>(
    `SELECT hint_id
       FROM member_tour_hints
      WHERE org_id = $1 AND principal_id = $2
      ORDER BY hint_id ASC`,
    [orgId, principalId]
  );
  return rows.map((row) => row.hint_id);
}

/** Records tips as closed, several at once when a member turns tips off. */
export async function dismissMemberTourHints(
  orgId: string,
  principalId: string,
  hintIds: readonly string[]
): Promise<string[]> {
  if (hintIds.length > 0) {
    await query(
      `INSERT INTO member_tour_hints (org_id, principal_id, hint_id)
       SELECT $1, $2, hint_id FROM unnest($3::text[]) AS hint_id
       ON CONFLICT (org_id, principal_id, hint_id) DO NOTHING`,
      [orgId, principalId, [...new Set(hintIds)]]
    );
  }
  return memberTourHints(orgId, principalId);
}
