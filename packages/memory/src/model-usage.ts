import { query, withTenantDatabase } from "./db";

export interface ModelUsageRecord {
  tenantId: string;
  route: string;
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  outcome: string;
  latencyMs: number;
  startedAt: Date;
}

export async function recordModelUsage(
  record: ModelUsageRecord,
  tenantPostgresUrl: string
): Promise<void> {
  await withTenantDatabase(tenantPostgresUrl, async () => {
    await query(
      `INSERT INTO model_usage (tenant_id, route, model, input_tokens, output_tokens, outcome, latency_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        record.tenantId,
        record.route,
        record.model,
        record.inputTokens ?? null,
        record.outputTokens ?? null,
        record.outcome,
        record.latencyMs,
        record.startedAt
      ]
    );
  });
}

export interface ModelUsageRow {
  id: number;
  tenant_id: string;
  route: string;
  model: string;
  input_tokens: number | null;
  output_tokens: number | null;
  outcome: string;
  latency_ms: number;
  created_at: Date;
}

export async function listModelUsage(
  tenantPostgresUrl: string
): Promise<ModelUsageRow[]> {
  return withTenantDatabase(tenantPostgresUrl, async () => {
    const rows = await query<ModelUsageRow>(
      `SELECT id, tenant_id, route, model, input_tokens, output_tokens, outcome, latency_ms, created_at
       FROM model_usage ORDER BY created_at DESC, id DESC`
    );
    return rows;
  });
}
