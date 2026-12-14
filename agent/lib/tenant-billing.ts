import { getTenant, withDatabaseDiagnostics, withTenantDatabase, type Tenant } from "@puffle/memory";
import { databaseDiagnosticsSink } from "./database-diagnostics.ts";

export interface TenantBillingScopeDependencies {
  getTenant(orgId: string): Promise<Tenant | null>;
  withTenantDatabase<T>(connectionString: string, work: () => Promise<T>): Promise<T>;
}

const defaults: TenantBillingScopeDependencies = { getTenant, withTenantDatabase };

/** Run one delayed billing operation in the database owned by its verified organization. */
export async function withTenantBillingScope<T>(
  orgId: string,
  work: () => Promise<T>,
  dependencies: TenantBillingScopeDependencies = defaults
): Promise<T> {
  const tenant = await dependencies.getTenant(orgId);
  if (tenant === null) throw new Error(`no active tenant named ${orgId}`);
  // Delayed billing runs detached from the request that scheduled it, so the
  // verified tenant binding captured here is what its diagnostics carry.
  return withDatabaseDiagnostics(
    { store: "tenant", connectionString: tenant.postgresUrl, orgId },
    databaseDiagnosticsSink,
    () => dependencies.withTenantDatabase(tenant.postgresUrl, work)
  );
}
