import { Client } from "pg";
import { assertTenantId, controlPlaneConnectionString, findTenant, listTenants, saveTenant, type Tenant } from "./control-plane";
import { activateSessionComputerCutover, libpqCompatibleUrl, memoryConnectionString, withTenantDatabase } from "./db";
import { memoryDatabaseConfigured, singleTenantMode, TenantCapacityError } from "./single-tenant";

/**
 * Signup's other half. The control plane can say which database a tenant's
 * memory lives in, but until something creates that database a new customer has
 * nowhere to remember anything, and someone has to run `scripts/tenant.mjs` by
 * hand before they can use puffle at all.
 *
 * `TENANT_POSTGRES_ADMIN_URL` is a connection to the postgres server new tenant
 * databases are created on, and the database it names is only used to issue
 * `CREATE DATABASE`. One physical database per tenant is the isolation that
 * matters: a query in one tenant's database cannot name a table in another's,
 * whatever the runtime believes about who is asking. Whether the server behind
 * this url is one neon project holding many databases or a box of our own is a
 * hosting decision that never reaches the rest of the code.
 */
export function provisioningConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.TENANT_POSTGRES_ADMIN_URL) || (singleTenantMode(env) && memoryDatabaseConfigured(env));
}

function adminConnectionString(): string {
  const value = process.env.TENANT_POSTGRES_ADMIN_URL;
  if (!value && singleTenantMode() && memoryDatabaseConfigured()) return memoryConnectionString();
  if (!value) throw new Error("provisioning a tenant needs TENANT_POSTGRES_ADMIN_URL");
  return value;
}

/**
 * The tenant's database name. Dashes are legal inside quoted identifiers but
 * unpleasant in every tool that touches a database by name, so a slug becomes
 * `puffle_acme_corp`. The `puffle_` prefix keeps tenant databases distinguishable
 * from the admin database and from anything else sharing the server.
 */
export function tenantDatabaseName(tenantId: string): string {
  return `puffle_${assertTenantId(tenantId).replace(/-/g, "_")}`;
}

/**
 * The connection string for a database on the tenant server, which is the admin
 * connection with the database name swapped: every tenant database lives on the
 * server `TENANT_POSTGRES_ADMIN_URL` names, so a tenant url is never written down
 * anywhere and never differs from it except in the name.
 */
export function tenantConnectionString(databaseName: string): string {
  const url = new URL(adminConnectionString());
  url.pathname = `/${assertDatabaseName(databaseName)}`;
  return url.toString();
}

/**
 * A database name in a statement that cannot bind it as a parameter, since
 * `CREATE DATABASE` and `DROP DATABASE` take no parameters. Names come from
 * `tenantDatabaseName`, so this is defence against a caller passing something
 * else rather than against the naming.
 */
function assertDatabaseName(name: string): string {
  if (!/^puffle_[a-z0-9_]+$/.test(name)) throw new Error(`${name} is not a puffle tenant database name`);
  return name;
}

/**
 * The dedicated database a deleted workspace's tenant url points at, or null
 * when there is nothing safe to drop: no tenant admin url configured, the url
 * points at a different server, the database name is not one `puffle_` name we
 * would have created, or the tenant shares a database with the control plane
 * (a local run), where a drop would take the deployment with it. Workspace
 * deletion erases the rows either way; this only answers whether the whole
 * database can also go.
 */
export function droppableTenantDatabase(postgresUrl: string): string | null {
  if (!provisioningConfigured()) return null;
  try {
    const admin = new URL(adminConnectionString());
    const tenant = new URL(libpqCompatibleUrl(postgresUrl));
    if (tenant.host !== admin.host) return null;
    const name = tenant.pathname.replace(/^\//, "");
    if (!/^puffle_[a-z0-9_]+$/.test(name)) return null;
    const controlPlane = process.env.CONTROL_PLANE_POSTGRES_URL
      || (singleTenantMode() && memoryDatabaseConfigured() ? controlPlaneConnectionString() : undefined);
    if (controlPlane) {
      const shared = new URL(libpqCompatibleUrl(controlPlane));
      if (tenant.host === shared.host && tenant.pathname === shared.pathname) return null;
    }
    return name;
  } catch {
    return null;
  }
}

/** Whether the tenant server already has a database of that name. */
export async function tenantDatabaseExists(databaseName: string): Promise<boolean> {
  const name = assertDatabaseName(databaseName);
  return withAdminClient(async (client) => {
    const found = await client.query<{ datname: string }>("SELECT datname FROM pg_database WHERE datname = $1", [
      name
    ]);
    return found.rows.length > 0;
  });
}

/**
 * Creates an empty database on the tenant server, and says whether it had to.
 * The schema is not applied here, the same as in `provisionTenant`: opening the
 * database applies it, and a cutover restores a copy into it instead.
 */
export async function createTenantDatabase(databaseName: string): Promise<boolean> {
  const name = assertDatabaseName(databaseName);
  return withAdminClient(async (client) => {
    try {
      await client.query(`CREATE DATABASE "${name}"`);
      return true;
    } catch (cause) {
      if (isDuplicateDatabase(cause)) return false;
      throw cause;
    }
  });
}

/**
 * Drops a database on the tenant server, disconnecting whatever is still reading
 * it. A cutover calls this on the database the workspace has stopped reading, so
 * a connection still open on it is a pooled one from before the repoint, and
 * leaving the database behind is worse than closing that connection: it is a
 * second copy of a customer's chats and memory with nothing naming it.
 */
export async function dropTenantDatabase(databaseName: string): Promise<void> {
  const name = assertDatabaseName(databaseName);
  await withAdminClient(async (client) => {
    await client.query("UPDATE pg_database SET datallowconn = false WHERE datname = $1", [name]).catch(() => undefined);
    await client.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1", [name]);
    await client.query(`DROP DATABASE IF EXISTS "${name}"`);
  });
}

/**
 * Postgres says `42P04` when the database it was asked to create is already
 * there, and `23505` when a database of that name appeared while it was being
 * created, which is the same news arriving from the catalog instead.
 */
function isDuplicateDatabase(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return false;
  return cause.code === "42P04" || cause.code === "23505";
}

async function withAdminClient<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: libpqCompatibleUrl(adminConnectionString()) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/**
 * Creates the tenant's database and its control plane row, and returns the
 * tenant. Idempotent, because it runs on a request rather than behind a webhook
 * we can guarantee arrives exactly once: an existing tenant is returned
 * untouched, and an existing database is adopted rather than an error.
 *
 * The schema is normally applied lazily when the tenant is first opened. Once
 * session computers are globally enabled, a brand-new tenant is the exception:
 * it is opened here to record the already-completed keyed-billing cutover.
 */
export async function provisionTenant(tenantId: string): Promise<Tenant> {
  const existing = await findTenant(assertTenantId(tenantId));
  if (existing !== null) return existing;
  if (singleTenantMode() && (await listTenants()).length > 0) {
    const raced = await findTenant(tenantId);
    if (raced !== null) return raced;
    throw new TenantCapacityError();
  }
  const databaseName = tenantDatabaseName(tenantId);
  let createdHere = false;
  await withAdminClient(async (client) => {
    const found = await client.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname = $1",
      [databaseName]
    );
    if (found.rows.length > 0) return;
    try {
      // CREATE DATABASE takes no parameters and cannot run inside a transaction,
      // so the name is quoted rather than bound. It comes from a validated slug.
      await client.query(`CREATE DATABASE "${databaseName}"`);
      createdHere = true;
    } catch (cause) {
      // A customer's first two requests can overlap, and then both of them see
      // no database and both try to create one. The loser is told the database
      // already exists, which is the state it wanted anyway.
      if (!isDuplicateDatabase(cause)) throw cause;
    }
  });

  const postgresUrl = tenantConnectionString(assertDatabaseName(databaseName));
  try {
    await saveTenant(tenantId, postgresUrl, { executorBackend: "v2" });
  } catch (cause) {
    if (cause instanceof TenantCapacityError && createdHere) {
      await dropTenantDatabase(databaseName).catch(() => {
        console.warn("tenant database cleanup failed after capacity refusal", { tenantId, databaseName });
      });
    }
    throw cause;
  }
  if (process.env.PUFFLE_SESSION_COMPUTERS_ENABLED === "1") {
    await withTenantDatabase(postgresUrl, activateSessionComputerCutover);
  }
  const tenant = await findTenant(tenantId);
  if (tenant === null) throw new Error(`provisioned ${tenantId} but the control plane has no row`);
  return tenant;
}
