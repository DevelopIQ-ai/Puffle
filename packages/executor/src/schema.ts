/**
 * Puffle-owned tables beside Executor's own. Executor keeps connector source
 * and build output here instead of on local disk, so the Vercel runtime stays
 * stateless and a customer's connectors live in that customer's database.
 */
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Bump when a statement below changes; the advisory lock serializes appliers.
const SCHEMA_LOCK = 0x7e5c_0003;

const statements = [
  `create table if not exists puffle_executor_admission (
     org_id text primary key,
     state text not null default 'open' check (state in ('open', 'frozen')),
     fence_id uuid,
     epoch bigint not null default 0 check (epoch >= 0),
     check ((state = 'frozen') = (fence_id is not null))
   )`,
  `create table if not exists puffle_executor_admission_leases (
     org_id text not null references puffle_executor_admission (org_id),
     lease_id uuid not null,
     epoch bigint not null,
     created_at timestamptz not null default now(),
     primary key (org_id, lease_id)
   )`,
  `create table if not exists puffle_executor_blobs (
     org_id text not null,
     key text not null,
     body bytea not null,
     updated_at timestamptz not null default now(),
     primary key (org_id, key)
   )`,
  `create table if not exists puffle_executor_source_commits (
     org_id text not null,
     code text not null,
     commit_id text not null,
     parent text,
     author text not null,
     message text not null,
     files jsonb not null,
     created_at bigint not null,
     primary key (org_id, code, commit_id)
   )`,
  `create table if not exists puffle_executor_source_refs (
     org_id text not null,
     code text not null,
     branch text not null,
     commit_id text not null,
     primary key (org_id, code, branch)
   )`,
  `create table if not exists puffle_executor_source_repos (
     org_id text not null,
     code text not null,
     primary key (org_id, code)
   )`,
];

/** Apply the tables once per database; safe against a database that is already serving. */
export const ensurePuffleExecutorSchema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`select pg_advisory_xact_lock(${SCHEMA_LOCK})`;
      for (const statement of statements) yield* sql.unsafe(statement);
    }),
  );
});
