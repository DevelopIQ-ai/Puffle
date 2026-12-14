import type { PoolClient } from "pg";

/** This DDL is the pinned Better Auth 1.7.15 PostgreSQL schema plus Puffle's invariants. */
export const SELFHOST_AUTH_SCHEMA = `
-- better-auth@1.7.15, @better-auth/core@1.7.15, organization plugin
CREATE TABLE IF NOT EXISTS "puffle_auth_user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

CREATE TABLE IF NOT EXISTS "puffle_auth_session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references "puffle_auth_user" ("id") on delete cascade, "activeOrganizationId" text);

CREATE TABLE IF NOT EXISTS "puffle_auth_account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references "puffle_auth_user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

CREATE TABLE IF NOT EXISTS "puffle_auth_verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

CREATE TABLE IF NOT EXISTS "puffle_auth_organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" timestamptz not null, "metadata" text);

CREATE TABLE IF NOT EXISTS "puffle_auth_member" ("id" text not null primary key, "organizationId" text not null references "puffle_auth_organization" ("id") on delete cascade, "userId" text not null references "puffle_auth_user" ("id") on delete cascade, "role" text not null CHECK ("role" IN ('owner', 'admin', 'member')), "createdAt" timestamptz not null);

CREATE TABLE IF NOT EXISTS "puffle_auth_invitation" ("id" text not null primary key, "organizationId" text not null references "puffle_auth_organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "inviterId" text not null references "puffle_auth_user" ("id") on delete cascade);

CREATE INDEX IF NOT EXISTS "puffle_auth_session_userId_idx" on "puffle_auth_session" ("userId");

CREATE INDEX IF NOT EXISTS "puffle_auth_account_userId_idx" on "puffle_auth_account" ("userId");

CREATE INDEX IF NOT EXISTS "puffle_auth_verification_identifier_idx" on "puffle_auth_verification" ("identifier");

CREATE INDEX IF NOT EXISTS "puffle_auth_member_organizationId_idx" on "puffle_auth_member" ("organizationId");

CREATE INDEX IF NOT EXISTS "puffle_auth_member_userId_idx" on "puffle_auth_member" ("userId");

CREATE INDEX IF NOT EXISTS "puffle_auth_invitation_organizationId_idx" on "puffle_auth_invitation" ("organizationId");

CREATE INDEX IF NOT EXISTS "puffle_auth_invitation_email_idx" on "puffle_auth_invitation" ("email");

CREATE UNIQUE INDEX IF NOT EXISTS puffle_auth_one_organization ON "puffle_auth_organization" ((true));
CREATE UNIQUE INDEX IF NOT EXISTS puffle_auth_unique_member ON "puffle_auth_member" ("organizationId", "userId");
CREATE UNIQUE INDEX IF NOT EXISTS puffle_auth_unique_account ON "puffle_auth_account" ("providerId", "accountId");
CREATE UNIQUE INDEX IF NOT EXISTS puffle_auth_user_email_folded ON "puffle_auth_user" (lower("email"));
`;

/** Validate before recording a schema fingerprint, including legacy and partial installations. */
export async function validateSelfhostAuthSchema(client: PoolClient): Promise<void> {
  const expected = new Map<string, { type: string; required: boolean }>();
  for (const [, table, fields] of SELFHOST_AUTH_SCHEMA.matchAll(/CREATE TABLE IF NOT EXISTS "(puffle_auth_\w+)" \(([^\n]+)\);/g)) {
    for (const field of fields!.split(/, (?=")/)) {
      const match = /^"(\w+)" (text|boolean|timestamptz)\b/.exec(field);
      if (!match) throw new Error("Unrecognized self-host authentication DDL.");
      expected.set(`${table}.${match[1]}`, {
        type: match[2] === "timestamptz" ? "timestamp with time zone" : match[2]!,
        required: /\bnot null\b/.test(field)
      });
    }
  }
  if (expected.size < 50) throw new Error("Incomplete self-host authentication schema definition.");
  const columns = await client.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
    `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name LIKE 'puffle_auth_%'`
  );
  const actual = new Map(columns.rows.map((row) => [`${row.table_name}.${row.column_name}`, row]));
  for (const [key, field] of expected) {
    const row = actual.get(key);
    if (!row || row.data_type !== field.type || (row.is_nullable === "NO") !== field.required) {
      throw new Error("Self-host authentication schema is absent or incompatible.");
    }
  }
  const indexes = await client.query<{
    table_name: string; index_name: string; unique: boolean; valid: boolean; primary: boolean;
    columns: string[]; expression: string | null; predicate: string | null;
  }>(
    `SELECT t.relname AS table_name, x.relname AS index_name, i.indisunique AS unique,
            i.indisvalid AS valid, i.indisprimary AS primary,
            ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinal)
              JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key.attnum
              ORDER BY key.ordinal)::text[] AS columns,
            pg_get_expr(i.indexprs, i.indrelid) AS expression,
            pg_get_expr(i.indpred, i.indrelid) AS predicate
       FROM pg_index i JOIN pg_class t ON t.oid = i.indrelid JOIN pg_class x ON x.oid = i.indexrelid
      WHERE t.relnamespace = current_schema()::regnamespace AND t.relname LIKE 'puffle_auth_%'`
  );
  const names = new Map(indexes.rows.map((row) => [row.index_name, row]));
  for (const table of new Set([...expected.keys()].map((key) => key.split(".")[0]!))) {
    if (!indexes.rows.some((row) => row.table_name === table && row.primary && row.unique && row.valid)) {
      throw new Error("Self-host authentication primary key is absent or incompatible.");
    }
  }
  const uniqueIndexes: Record<string, { table: string; columns: string[]; expression?: string }> = {
    puffle_auth_user_email_key: { table: "puffle_auth_user", columns: ["email"] },
    puffle_auth_session_token_key: { table: "puffle_auth_session", columns: ["token"] },
    puffle_auth_organization_slug_key: { table: "puffle_auth_organization", columns: ["slug"] },
    puffle_auth_one_organization: { table: "puffle_auth_organization", columns: [], expression: "true" },
    puffle_auth_unique_member: { table: "puffle_auth_member", columns: ["organizationId", "userId"] },
    puffle_auth_unique_account: { table: "puffle_auth_account", columns: ["providerId", "accountId"] },
    puffle_auth_user_email_folded: { table: "puffle_auth_user", columns: [], expression: "lower(email)" }
  };
  for (const [name, expectedIndex] of Object.entries(uniqueIndexes)) {
    const row = names.get(name);
    if (!row?.unique || !row.valid || row.predicate !== null || row.table_name !== expectedIndex.table ||
        row.columns.join(",") !== expectedIndex.columns.join(",") ||
        (row.expression ?? undefined) !== expectedIndex.expression) {
      throw new Error("Self-host authentication uniqueness is absent or incompatible.");
    }
  }
  const constraints = await client.query<{
    table_name: string; column_name: string; referenced_table: string; referenced_column: string; delete_action: string;
  }>(
    `SELECT local_table.relname AS table_name, local_column.attname AS column_name,
            foreign_table.relname AS referenced_table, foreign_column.attname AS referenced_column,
            c.confdeltype AS delete_action
       FROM pg_constraint c
       JOIN pg_class local_table ON local_table.oid = c.conrelid
       JOIN pg_class foreign_table ON foreign_table.oid = c.confrelid
       JOIN pg_attribute local_column ON local_column.attrelid = local_table.oid
         AND local_column.attnum = c.conkey[1]
       JOIN pg_attribute foreign_column ON foreign_column.attrelid = foreign_table.oid
         AND foreign_column.attnum = c.confkey[1]
      WHERE c.contype = 'f' AND c.connamespace = current_schema()::regnamespace
        AND array_length(c.conkey, 1) = 1 AND local_table.relname LIKE 'puffle_auth_%'`
  );
  const actualForeignKeys = new Set(constraints.rows.filter((row) => row.delete_action === "c" && row.referenced_column === "id")
    .map((row) => `${row.table_name}.${row.column_name}:${row.referenced_table}`));
  for (const key of [
    "puffle_auth_session.userId:puffle_auth_user", "puffle_auth_account.userId:puffle_auth_user",
    "puffle_auth_member.organizationId:puffle_auth_organization", "puffle_auth_member.userId:puffle_auth_user",
    "puffle_auth_invitation.organizationId:puffle_auth_organization", "puffle_auth_invitation.inviterId:puffle_auth_user"
  ]) {
    if (!actualForeignKeys.has(key)) throw new Error("Self-host authentication foreign key is absent or incompatible.");
  }
  const primaryKeys = await client.query<{ table_name: string; column_name: string; columns: number }>(
    `SELECT table_class.relname AS table_name, column_class.attname AS column_name, i.indnkeyatts AS columns
       FROM pg_index i JOIN pg_class table_class ON table_class.oid = i.indrelid
       JOIN pg_attribute column_class ON column_class.attrelid = table_class.oid
         AND column_class.attnum = i.indkey[0]
      WHERE i.indisprimary AND table_class.relnamespace = current_schema()::regnamespace
        AND table_class.relname LIKE 'puffle_auth_%'`
  );
  for (const table of new Set([...expected.keys()].map((key) => key.split(".")[0]!))) {
    if (!primaryKeys.rows.some((row) => row.table_name === table && row.column_name === "id" && row.columns === 1)) {
      throw new Error("Self-host authentication primary key is absent or incompatible.");
    }
  }
  const memberChecks = await client.query<{ definition: string }>(
    `SELECT pg_get_constraintdef(c.oid) AS definition FROM pg_constraint c
       JOIN pg_class t ON t.oid = c.conrelid
      WHERE c.contype = 'c' AND t.relnamespace = current_schema()::regnamespace
        AND t.relname = 'puffle_auth_member'`
  );
  if (!memberChecks.rows.some(({ definition }) => {
    const roles = [...definition.matchAll(/'([^']+)'::text/g)].map(([, role]) => role).sort();
    return definition.includes("role") && roles.join(",") === "admin,member,owner";
  })) {
    throw new Error("Self-host authentication member role constraint is absent or incompatible.");
  }
}
