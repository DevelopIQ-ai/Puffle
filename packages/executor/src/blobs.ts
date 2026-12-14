/** Executor build output in the tenant database, scoped by org like every other tenant row. */
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { BlobStoreError, type BlobStorage } from "@executor-js/sdk/core";

export const postgresBlobStore = (sql: SqlClient.SqlClient, orgId: string): BlobStorage => ({
  get: (key) =>
    sql<{ body: Uint8Array }>`
      select body from puffle_executor_blobs where org_id = ${orgId} and key = ${key}
    `.pipe(
      Effect.map((rows) => Option.fromNullishOr(rows[0]?.body).pipe(Option.map((body) => new Uint8Array(body)))),
      Effect.mapError(() => new BlobStoreError({ operation: "get" })),
    ),
  // A put publishes the complete object, so an upsert replaces it whole.
  put: (key, body) =>
    sql`
      insert into puffle_executor_blobs (org_id, key, body) values (${orgId}, ${key}, ${body})
      on conflict (org_id, key) do update set body = excluded.body, updated_at = now()
    `.pipe(
      Effect.asVoid,
      Effect.mapError(() => new BlobStoreError({ operation: "put" })),
    ),
  remove: (key) =>
    sql`delete from puffle_executor_blobs where org_id = ${orgId} and key = ${key}`.pipe(
      Effect.asVoid,
      Effect.mapError(() => new BlobStoreError({ operation: "remove" })),
    ),
});
