import { TENANT_SCHEMA, releaseTenant, type Tenant } from "@puffle/memory";
import { captureIncidentEvent, productionIncidentsEnabled } from "./production-incident.ts";
import { errorAlertWebhook } from "./error-alert-routing.ts";
import { postHogEventSink, type PostHogEventSink } from "./posthog-events.ts";

type Snapshot = Pick<Tenant, "tenantId" | "postgresUrl">;

const schemaSql = TENANT_SCHEMA;
const schemaIdentifiers = new Set(
  [...schemaSql.matchAll(/(?:CREATE TABLE IF NOT EXISTS|CONSTRAINT|CREATE (?:UNIQUE )?INDEX IF NOT EXISTS)\s+(\w+)/g)]
    .map(match => match[1])
);
// PostgreSQL also names inline constraints from application-owned tables and
// columns. Keep the candidates finite rather than accepting arbitrary suffixes.
for (const [, table, definition] of schemaSql.matchAll(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*?)\n\);/g)) {
  schemaIdentifiers.add(`${table}_pkey`);
  schemaIdentifiers.add(`${table}_check`);
  for (const [, column] of definition!.matchAll(/^\s*(\w+)\s+(?:TEXT|BOOLEAN|INTEGER|BIGINT|BIGSERIAL|SERIAL|NUMERIC|TIMESTAMPTZ|JSONB|BYTEA|UUID)\b/gm)) {
    for (const suffix of ["key", "check", "fkey"]) schemaIdentifiers.add(`${table}_${column}_${suffix}`);
  }
  for (const [, columns] of definition!.matchAll(/UNIQUE\s*\(([\w,\s]+)\)/g)) {
    schemaIdentifiers.add(`${table}_${columns!.trim().split(/\s*,\s*/).join("_")}_key`);
  }
}

function databaseErrorCode(cause: unknown): string {
  const error = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
  let code = typeof error.code === "string" &&
    /^(?:(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EAI_AGAIN|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID)$/.test(error.code)
    ? error.code : "unknown";
  if (code === "unknown" && cause instanceof Error) {
    if (/^Query read timeout$/i.test(cause.message)) code = "query_timeout";
    else if (/remaining connection slots|too many (clients|connections)/i.test(cause.message)) code = "connections_exhausted";
    else if (/timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(cause.message)) code = "connection_timeout";
    else if (/Connection terminated/i.test(cause.message)) code = "connection_terminated";
  }
  return code;
}

/** Only fixed error codes and application-owned schema names leave the exception. */
export function tenantSweepFailureMetadata(cause: unknown, postgresUrl?: string): Record<string, string> {
  const error = typeof cause === "object" && cause !== null ? cause as Record<string, unknown> : {};
  let provider = "unknown";
  try {
    const host = new URL(postgresUrl!).hostname;
    provider = host.endsWith(".neon.tech") ? "neon"
      : host.endsWith(".supabase.com") || host.endsWith(".supabase.co") ? "supabase" : "other";
  } catch { /* A missing or invalid URL is not diagnostic content. */ }
  const metadata: Record<string, string> = { database_error_code: databaseErrorCode(cause), database_provider: provider };
  if (typeof error.cause === "object" && error.cause !== null) metadata.database_cause_code = databaseErrorCode(error.cause);
  for (const field of ["table", "constraint"] as const) {
    const value = error[field];
    if (typeof value === "string" && schemaIdentifiers.has(value)) metadata[field] = value;
  }
  return metadata;
}

/**
 * Postgres refusing or dropping the connection itself, as opposed to a query
 * that ran and failed. These are the errors that mean every tenant after this
 * one will fail the same way, and that no receipt can be written about it.
 */
export function databaseUnavailable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && /^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|0800[0136]|53\d{3}|57P0[123])$/.test(code)) return true;
  const message = error instanceof Error ? error.message : "";
  return /remaining connection slots|too many (clients|connections)|timeout exceeded when trying to connect|Connection terminated/i.test(message);
}

const ALERT_SUPPRESSION_MS = 10 * 60_000;
const lastAlertAt = new Map<string, number>();

/**
 * Tells the dedicated operator channel that a background job cannot reach the
 * database. The usual incident path writes a receipt to the database first,
 * which is exactly what cannot happen here, so this one is fenced in memory:
 * one notice per job per process every ten minutes. No error prose is sent.
 */
export async function reportDatabaseUnavailable(
  job: string,
  options: { env?: NodeJS.ProcessEnv; fetch?: typeof globalThis.fetch; now?: () => number; log?: (line: string) => void; cause?: unknown; postgresUrl?: string; tenantId?: string; sink?: PostHogEventSink } = {}
): Promise<boolean> {
  const env = options.env ?? process.env;
  const log = options.log ?? console.error;
  const metadata = tenantSweepFailureMetadata(options.cause, options.postgresUrl);
  log(`${job}: database_unavailable ${JSON.stringify(metadata)}`);
  if (!productionIncidentsEnabled(env)) return false;
  const release = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  const safeRelease = /^[a-zA-Z0-9_.:-]{1,160}$/.test(release) ? release : "unknown";
  const safeJob = /^[a-zA-Z0-9_.:-]{1,160}$/.test(job) ? job : "unknown";
  const tenantId = options.tenantId;
  try {
    await captureIncidentEvent(options.sink ?? postHogEventSink(), {
      distinctId: "system:tenant-sweep",
      event: "production_incident",
      properties: {
        kind: "platform_failed", failure_code: "database_unavailable", operation: safeJob,
        job: safeJob, environment: "production", release: safeRelease, ...metadata,
        ...(tenantId !== undefined && /^[a-zA-Z0-9_.:-]{1,200}$/.test(tenantId) ? { puffle_organization_id: tenantId } : {}),
        $process_person_profile: false
      },
      disableGeoip: true
    });
  } catch { /* Telemetry must not prevent the independent Slack alert. */ }
  const webhook = errorAlertWebhook(env, "operator");
  if (!webhook) return false;
  const now = (options.now ?? Date.now)();
  const previous = lastAlertAt.get(job);
  if (previous !== undefined && now - previous < ALERT_SUPPRESSION_MS) return false;
  const text = [
    "Puffle production incident: database unavailable",
    "Scope: infrastructure",
    `job=${safeJob}`,
    ...(tenantId !== undefined && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(tenantId) ? [`organization_id=${tenantId}`] : []),
    "failure_code=database_unavailable",
    `database_error_code=${metadata.database_error_code}`,
    `database_provider=${metadata.database_provider}`,
    ...(metadata.database_cause_code ? [`database_cause_code=${metadata.database_cause_code}`] : []),
    ...(metadata.table ? [`table=${metadata.table}`] : []),
    ...(metadata.constraint ? [`constraint=${metadata.constraint}`] : []),
    `release=${safeRelease}`,
    "A tenant database connection was unavailable. Check runtime diagnostics for the failing tenant and database error code."
  ].join("\n");
  try {
    const response = await (options.fetch ?? globalThis.fetch)(webhook, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, unfurl_links: false, unfurl_media: false }),
      signal: AbortSignal.timeout(3_000)
    });
    if (response.ok) lastAlertAt.set(job, now);
    return response.ok;
  } catch {
    return false;
  }
}

/** Test seam: forgets the in-process suppression window. */
export function resetDatabaseUnavailableAlerts(): void {
  lastAlertAt.clear();
}

/** How long one tenant's unit of work may hold a sweep before it is skipped. */
export const DEFAULT_TENANT_SWEEP_DEADLINE_MS = 25_000;

/**
 * Consecutive connection-level failures that read as one shared outage rather
 * than independent dead tenant databases. A single dead tenant never stops a
 * sweep; three in a row means the network or every database is down and the
 * rest of the list would fail identically.
 */
export const UNAVAILABLE_SWEEP_STOP_THRESHOLD = 3;

/**
 * Bounded units of work that lost their race and are still running. Each one
 * keeps whatever it was using (open connections, in-flight fetches) until it
 * settles, so the count is what remains alive after a sweep reports done.
 */
let outstandingWork = 0;

/** How many bounded units of work are still running past their deadline. */
export function outstandingBoundedWork(): number {
  return outstandingWork;
}

/**
 * Races `run` against `ms` and returns "timeout" when the deadline wins.
 * The loser is not cancelled: it settles in the background, swallowed so a
 * late rejection cannot crash the process after the sweep moved on.
 */
export async function bounded<T>(run: () => Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tracked = Promise.resolve().then(run);
  void tracked.catch(() => {});
  try {
    const outcome = await Promise.race([
      tracked,
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      })
    ]);
    if (outcome === "timeout") {
      outstandingWork += 1;
      const settled = () => { outstandingWork -= 1; };
      void tracked.then(settled, settled);
    }
    return outcome;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Visits each tenant in turn and lets go of its database connections before
 * moving on, so the sweep holds one tenant's connections at a time however
 * many tenants there are. One tenant's failure is logged and does not stop the
 * others. A tenant whose own database is refusing connections is reported and
 * skipped: a permanently dead tenant (a suspended org's torn-down database)
 * must not starve every tenant after it. Only several consecutive tenants
 * failing the same way reads as a shared outage, and the sweep stops then.
 *
 * Each tenant's work has a deadline: a tenant whose database stalls (a hung
 * connection handshake emits no error until the whole cron invocation dies)
 * is skipped so one stalled tenant cannot hold the entire sweep and turn a
 * local stall into a runtime timeout that names nobody. Skipped work is
 * durable and retried on the next tick.
 *
 * `budgetMs` bounds the sweep as a whole: once it is spent the loop stops
 * taking new tenants and reports the remainder deferred, so a long tenant
 * list cannot run the invocation into the runtime limit. Deferred tenants are
 * visited on the next tick, which is only safe when a skipped visit is
 * idempotent.
 */
export async function sweepTenants<T extends Snapshot>(
  job: string,
  tenants: readonly T[],
  work: (tenant: T) => Promise<void>,
  options: {
    log?: (line: string) => void;
    report?: typeof reportDatabaseUnavailable;
    release?: (tenant: T) => Promise<void>;
    deadlineMs?: number;
    budgetMs?: number;
  } = {}
): Promise<{ visited: number; failed: number; skipped: number; stopped: boolean; deferred: number }> {
  const log = options.log ?? console.error;
  const report = options.report ?? reportDatabaseUnavailable;
  const release = options.release ?? releaseTenant;
  const deadlineMs = options.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const budgetAt = options.budgetMs === undefined ? undefined : Date.now() + options.budgetMs;
  let visited = 0;
  let failed = 0;
  let skipped = 0;
  let deferred = 0;
  let stopped = false;
  let consecutiveUnavailable = 0;
  for (const tenant of tenants) {
    if (budgetAt !== undefined && Date.now() >= budgetAt) {
      deferred = tenants.length - visited;
      break;
    }
    visited += 1;
    try {
      const outcome = await bounded(() => work(tenant), deadlineMs);
      if (outcome === "timeout") {
        skipped += 1;
        consecutiveUnavailable = 0;
        log(`${job}: tenant ${tenant.tenantId} skipped timeout after ${Math.round(deadlineMs / 1000)}s ${JSON.stringify(tenantSweepFailureMetadata(undefined, tenant.postgresUrl))}`);
      } else {
        consecutiveUnavailable = 0;
      }
    } catch (cause) {
      failed += 1;
      log(`${job}: tenant ${tenant.tenantId} failed ${JSON.stringify(tenantSweepFailureMetadata(cause, tenant.postgresUrl))}`);
      if (databaseUnavailable(cause)) {
        consecutiveUnavailable += 1;
        await report(job, { cause, postgresUrl: tenant.postgresUrl, tenantId: tenant.tenantId });
        if (consecutiveUnavailable >= UNAVAILABLE_SWEEP_STOP_THRESHOLD) stopped = true;
      } else {
        consecutiveUnavailable = 0;
      }
    } finally {
      // The close waits for the tenant's in-flight scopes; a skipped tenant
      // can hold one open past the deadline, so the release is bounded too
      // rather than trading one stall for another.
      await bounded(() => release(tenant), deadlineMs);
    }
    if (stopped) break;
  }
  log(`${job}: sweep completed visited=${visited} failed=${failed} skipped=${skipped} stopped=${stopped} deferred=${deferred} outstanding=${outstandingBoundedWork()}`);
  return { visited, failed, skipped, stopped, deferred };
}
