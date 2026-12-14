import { query, withTenantDatabase } from "./db";
import type { BillingAmount } from "./model-choices";

export type ConsoleUsageCostStatus = "measured" | "not_billed";
const CONSOLE_USAGE_RETRY_DELAYS_MS = [0, 50, 250] as const;

/** A settled model call initiated through Puffle's Clerk-protected web console. */
export interface ConsoleModelUsageRecord {
  orgId: string;
  actionId: string;
  clerkUserId: string;
  sessionId: string;
  model: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  /** Present only where Puffle billed or measured the call itself. */
  cost?: BillingAmount;
  costStatus: ConsoleUsageCostStatus;
  outcome: string;
  startedAt: Date;
}

/** One member's aggregate usage in the selected organization. */
export interface ConsoleMemberUsage {
  clerkUserId: string;
  inputTokens: bigint;
  cachedInputTokens: bigint;
  outputTokens: bigint;
  measuredCost: BillingAmount;
  /** Tokens paid for through a member's personal subscription, not Puffle. */
  notBilledTokens: bigint;
}

function tokenCount(value: number | undefined, name: string): number | null {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
  return value;
}

/**
 * Writes once per provider attempt. The action id is the idempotency key, so a
 * workflow retry cannot inflate a member or organization total.
 */
function assertRecord(record: ConsoleModelUsageRecord): void {
  if (record.orgId.length === 0 || record.actionId.length === 0 || record.clerkUserId.length === 0 || record.sessionId.length === 0) {
    throw new Error("console model usage requires verified organization, action, user, and session identifiers");
  }
  if (record.costStatus === "measured" && record.cost === undefined) throw new Error("measured console usage requires a cost");
  if (record.costStatus === "not_billed" && record.cost !== undefined) throw new Error("personal subscription usage must not have a Puffle cost");
  if (record.cost !== undefined && record.cost < 0n) throw new Error("console model usage cost must not be negative");
}

/** Inserts on a tenant transaction's client, or on its own as one statement. */
export async function insertConsoleModelUsage(
  client: { query(text: string, values?: unknown[]): Promise<unknown> },
  record: ConsoleModelUsageRecord
): Promise<void> {
  assertRecord(record);
  await client.query(
    `INSERT INTO console_model_usage
      (org_id, action_id, clerk_user_id, session_id, model, input_tokens, cached_input_tokens, output_tokens, cost_amount, cost_status, outcome, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (org_id, action_id) DO NOTHING`,
    [
      record.orgId,
      record.actionId,
      record.clerkUserId,
      record.sessionId,
      record.model,
      tokenCount(record.inputTokens, "input tokens"),
      tokenCount(record.cachedInputTokens, "cached input tokens"),
      tokenCount(record.outputTokens, "output tokens"),
      record.cost?.toString() ?? null,
      record.costStatus,
      record.outcome,
      record.startedAt
    ]
  );
}

export async function recordConsoleModelUsage(
  record: ConsoleModelUsageRecord,
  tenantPostgresUrl: string
): Promise<void> {
  assertRecord(record);
  let lastError: unknown;
  for (const delayMs of CONSOLE_USAGE_RETRY_DELAYS_MS) {
    if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    try {
      // One idempotent INSERT needs no transaction around it.
      await withTenantDatabase(tenantPostgresUrl, async () => {
        await insertConsoleModelUsage({ query: (text, values) => query(text, values) }, record);
      });
      return;
    } catch (cause) {
      lastError = cause;
    }
  }
  throw lastError;
}

/** Returns only the selected organization, optionally narrowed to one member. */
export async function listConsoleMemberUsage(
  tenantPostgresUrl: string,
  orgId: string,
  clerkUserId?: string,
  startAt?: Date
): Promise<ConsoleMemberUsage[]> {
  return withTenantDatabase(tenantPostgresUrl, async () => {
    const rows = await query<{
      clerk_user_id: string;
      input_tokens: string;
      cached_input_tokens: string;
      output_tokens: string;
      measured_cost: string;
      not_billed_tokens: string;
    }>(
      `SELECT clerk_user_id,
              COALESCE(SUM(input_tokens), 0)::text AS input_tokens,
              COALESCE(SUM(cached_input_tokens), 0)::text AS cached_input_tokens,
              COALESCE(SUM(output_tokens), 0)::text AS output_tokens,
              COALESCE(SUM(cost_amount) FILTER (WHERE cost_status = 'measured'), 0)::text AS measured_cost,
              COALESCE(SUM(CASE WHEN cost_status = 'not_billed' THEN COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) ELSE 0 END), 0)::text AS not_billed_tokens
         FROM console_model_usage
        WHERE org_id = $1 AND ($2::text IS NULL OR clerk_user_id = $2)
          AND ($3::timestamptz IS NULL OR created_at >= $3)
        GROUP BY clerk_user_id
        ORDER BY measured_cost DESC, clerk_user_id ASC`,
      [orgId, clerkUserId ?? null, startAt ?? null]
    );
    return rows.map((row) => ({
      clerkUserId: row.clerk_user_id,
      inputTokens: BigInt(row.input_tokens),
      cachedInputTokens: BigInt(row.cached_input_tokens),
      outputTokens: BigInt(row.output_tokens),
      measuredCost: BigInt(row.measured_cost),
      notBilledTokens: BigInt(row.not_billed_tokens)
    }));
  });
}
