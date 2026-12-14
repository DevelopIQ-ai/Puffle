import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PoolClient, QueryResultRow } from "pg";
import { assertTenantId, browserLoginStoreMetadata, persistBrowserLoginKey, withControlPlaneTransaction } from "./control-plane";
import { query, transaction, withTenantDatabase, withoutMemoryTransaction } from "./db";
import { open as openDeployment, seal as sealDeployment } from "./seal";

interface Scope {
  orgId: string;
  principalId: string;
  key: Buffer;
  membershipActive: boolean;
  readOnly?: true;
}
const scope = new AsyncLocalStorage<Scope>();

/** Browser material has its own tenant key. Only its wrapped key and cutover
 * marker remain in the control plane. Keep the owner lock through tenant work
 * so an accepted departure cannot race a save or restore admission.
 *
 * A `shared` caller only reads. It still waits for any writer, so it never sees
 * a write half done, but readers no longer queue behind each other: one person's
 * open panes and sign-in cards poll at once, and in one queue they ran into the
 * lock timeout. A tenant whose browser material is not yet migrated always takes
 * the exclusive lock, because the first use migrates it. */
export async function withBrowserLoginStore<T>(orgId: string, principalId: string,
  work: () => Promise<T>, controlClient?: PoolClient, mode: "exclusive" | "shared" = "exclusive"): Promise<T> {
  const org = assertTenantId(orgId);
  const principal = principalId.trim();
  if (!principal || principal.length > 255) throw new Error("principalId is required");
  const current = scope.getStore();
  if (current) {
    if (current.orgId !== org || current.principalId !== principal) throw new Error("browser login scope mismatch");
    if (current.readOnly) throw new Error("browser login status cannot authorize a write");
    return work();
  }
  const run = async (client: PoolClient): Promise<T> => {
    // Migration only ever turns on, so a migrated tenant read before the lock stays migrated.
    const shared = mode === "shared" && (await client.query<{ migrated: boolean }>(
      "SELECT migrated FROM tenant_browser_login_keys WHERE tenant_id=$1", [org])).rows[0]?.migrated === true;
    await client.query(shared ? "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))" : "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
      [JSON.stringify(["browser-login-owner", org, principal])]);
    let metadata = await browserLoginStoreMetadata(org, principal, client);
    if (!metadata) throw new Error("browser login tenant is unavailable");
    let keyRow = metadata.sealed_key === null ? undefined : { sealed_key: metadata.sealed_key, migrated: metadata.migrated };
    if (!keyRow?.migrated) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`browser-login-migration:${org}`]);
      // Commit the key before the tenant import. A rollback of the caller's
      // control-plane transaction must never orphan already-imported ciphertext.
      if (!keyRow) await persistBrowserLoginKey(org, sealDeployment(randomBytes(32).toString("base64")));
      metadata = await browserLoginStoreMetadata(org, principal, client);
      if (!metadata || metadata.sealed_key === null) throw new Error("browser login tenant is unavailable");
      keyRow = { sealed_key: metadata.sealed_key, migrated: metadata.migrated };
    }
    const key = Buffer.from(openDeployment(keyRow!.sealed_key), "base64");
    if (key.length !== 32) throw new Error("invalid tenant browser login key");
    const membershipActive = metadata.status === "active" && metadata.membership_active;
    return withoutMemoryTransaction(() => withTenantDatabase(metadata.postgres_url, () => scope.run({ orgId: org, principalId: principal,
      key, membershipActive }, async () => {
      if (!keyRow!.migrated) {
        await migrate(client, org);
        await client.query("DELETE FROM browser_login_sessions WHERE org_id=$1", [org]);
        await client.query("DELETE FROM person_browser_logins WHERE tenant_id=$1", [org]);
        await client.query("UPDATE tenant_browser_login_keys SET migrated=true WHERE tenant_id=$1", [org]);
      }
      return work();
    })));
  };
  return controlClient ? run(controlClient) : withControlPlaneTransaction(run, { operation: "browser_login.owner_lock" });
}

export async function withBrowserLoginStatusStore<T>(orgId: string, principalId: string, work: () => Promise<T>): Promise<T> {
  const org = assertTenantId(orgId);
  const principal = principalId.trim();
  if (!principal || principal.length > 255) throw new Error("principalId is required");
  const current = scope.getStore();
  if (current) {
    if (current.orgId !== org || current.principalId !== principal) throw new Error("browser login scope mismatch");
    return work();
  }
  const metadata = await browserLoginStoreMetadata(org, principal);
  if (!metadata) throw new Error("browser login tenant is unavailable");
  if (!metadata.migrated || metadata.sealed_key === null) return withBrowserLoginStore(org, principal, work);
  const key = Buffer.from(openDeployment(metadata.sealed_key), "base64");
  if (key.length !== 32) throw new Error("invalid tenant browser login key");
  return withoutMemoryTransaction(() => withTenantDatabase(metadata.postgres_url, () => scope.run({
    orgId: org, principalId: principal, key, membershipActive: metadata.status === "active" && metadata.membership_active, readOnly: true
  }, work)));
}

function currentScope(): Scope {
  const current = scope.getStore();
  if (!current) throw new Error("browser login tenant scope is required");
  return current;
}

export function browserLoginMembershipInScope(orgId: string, principalId: string): boolean | undefined {
  const current = scope.getStore();
  if (!current) return undefined;
  if (current.orgId !== orgId || current.principalId !== principalId) throw new Error("browser login scope mismatch");
  return current.membershipActive;
}

export function browserLoginMembershipInScopeForPredicate(): boolean | undefined {
  return scope.getStore()?.membershipActive;
}

export function sealBrowserLogin(plaintext: string): string {
  const current = currentScope();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", current.key, iv);
  cipher.setAAD(Buffer.from(current.orgId));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["b1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

export function openBrowserLogin(sealed: string): string {
  const current = currentScope();
  const [version, iv, tag, body, extra] = sealed.split(".");
  if (version !== "b1" || iv === undefined || tag === undefined || body === undefined || extra !== undefined) {
    throw new Error("invalid tenant browser login ciphertext");
  }
  const nonce = ciphertextPart(iv);
  const authTag = ciphertextPart(tag);
  if (nonce.length !== 12 || authTag.length !== 16) throw new Error("invalid tenant browser login ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", current.key, nonce, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(current.orgId));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertextPart(body)), decipher.final()]).toString("utf8");
}

function ciphertextPart(value: string): Buffer {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new Error("invalid tenant browser login ciphertext");
  return bytes;
}

export async function browserLoginQuery<Row extends QueryResultRow>(sql: string, parameters: readonly unknown[] = []): Promise<Row[]> {
  currentScope();
  return query<Row>(sql, parameters);
}

export async function browserLoginTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  if (currentScope().readOnly) throw new Error("browser login status cannot authorize a write");
  return transaction(work);
}

async function migrate(controlClient: PoolClient, orgId: string): Promise<void> {
  // A target commit followed by a control-plane rollback is safe to retry:
  // imports never overwrite target rows, and the wrapped key is stable.
  const sources = [
    { source: "person_browser_logins", target: "tenant_person_browser_logins", org: "tenant_id",
      sealed: ["sealed_login"] },
    { source: "browser_login_sessions", target: "tenant_browser_login_sessions", org: "org_id",
      sealed: ["sealed_challenge", "sealed_copy_snapshot", "sealed_copy_versions", "sealed_copy_removal_epochs"] }
  ];
  await transaction(async client => {
    for (const table of sources) {
      const rows = await controlClient.query(`SELECT * FROM ${table.source} WHERE ${table.org}=$1 FOR UPDATE`, [orgId]);
      for (const row of rows.rows) {
        for (const column of table.sealed) {
          if (row[column] !== null && row[column] !== undefined) row[column] = sealBrowserLogin(openDeployment(row[column]));
        }
        const columns = Object.keys(row);
        await client.query(`INSERT INTO ${table.target} (${columns.join(",")})
          VALUES (${columns.map((_, i) => `$${i + 1}`).join(",")}) ON CONFLICT DO NOTHING`, columns.map(column => row[column]));
      }
    }
  });
}
