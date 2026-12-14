/**
 * Connector source history in the tenant database, in place of Executor's bare
 * Git repositories on local disk. Commits are immutable rows, branches are
 * compare-and-swap refs. There is no Git wire protocol: nobody clones these.
 */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { SourceCommit, SourceError, SourceFiles } from "@executor-js/sdk/core";
import { Branch, sourceFiles, type RepositoryBackend } from "@executor-js/app-source";

const AUTHOR = "Puffle";
const HISTORY_LIMIT = 50;

const decodeFiles = Schema.decodeUnknownEffect(SourceFiles);
const decodeBranch = Schema.decodeUnknownEffect(Branch);

// Stable ordering, so identical content and parent always give the same id.
const commitId = async (fields: unknown): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(JSON.stringify(fields)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
};

const storageFailure = () => new SourceError({ reason: "storage" });

export const postgresRepositories = (sql: SqlClient.SqlClient, orgId: string): RepositoryBackend => {
  const refOf = (code: string, branch: string) =>
    sql<{ commit_id: string }>`
      select commit_id from puffle_executor_source_refs
      where org_id = ${orgId} and code = ${code} and branch = ${branch}
    `.pipe(Effect.map((rows) => rows[0]?.commit_id ?? null));

  const snapshot = (code: string, commit: string) =>
    sql<{ files: unknown }>`
      select files from puffle_executor_source_commits
      where org_id = ${orgId} and code = ${code} and commit_id = ${commit}
    `.pipe(Effect.map((rows) => rows[0]));

  const create = (code: string) =>
    sql`
      insert into puffle_executor_source_repos (org_id, code) values (${orgId}, ${code})
      on conflict do nothing
    `.pipe(Effect.asVoid, Effect.mapError(storageFailure));

  return {
    create,

    history: (code) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ commit_id: string; parent: string | null; author: string; message: string; created_at: string }>`
          with recursive chain as (
            select c.*, 1 as depth from puffle_executor_source_commits c
            join puffle_executor_source_refs r
              on r.org_id = c.org_id and r.code = c.code and r.commit_id = c.commit_id
            where r.org_id = ${orgId} and r.code = ${code} and r.branch = 'main'
            union all
            select c.*, chain.depth + 1 from puffle_executor_source_commits c
            join chain on c.org_id = chain.org_id and c.code = chain.code and c.commit_id = chain.parent
            where chain.depth < ${HISTORY_LIMIT}
          )
          select commit_id, parent, author, message, created_at from chain order by depth
        `;
        return rows.map((row) => ({
          commit: row.commit_id,
          author: row.author,
          message: row.message,
          timestamp: Math.floor(Number(row.created_at) / 1000),
        }));
      }).pipe(Effect.mapError(storageFailure)),

    head: (code, branch) =>
      decodeBranch(branch).pipe(
        Effect.mapError(() => new SourceError({ reason: "invalid-source" })),
        Effect.flatMap((name) => refOf(code, name).pipe(Effect.mapError(storageFailure))),
      ),

    // A commit id reads that exact commit; anything else must be a branch name.
    read: (code, ref) =>
      Effect.gen(function* () {
        const commit = Schema.is(SourceCommit)(ref)
          ? ref
          : yield* refOf(code, yield* decodeBranch(ref).pipe(Effect.mapError(() => new SourceError({ reason: "invalid-source" }))));
        if (commit === null) return yield* new SourceError({ reason: "not-found" });
        const row = yield* snapshot(code, commit);
        if (row === undefined) return yield* new SourceError({ reason: "not-found" });
        const files = yield* decodeFiles(row.files).pipe(Effect.mapError(() => new SourceError({ reason: "invalid-source" })));
        return { commit, files };
      }).pipe(Effect.mapError((error) => (Schema.is(SourceError)(error) ? error : storageFailure()))),

    // The ref moves only if it still points where the caller last saw it.
    commit: ({ id: code, branch, expected, files, message }) =>
      Effect.gen(function* () {
        const name = yield* decodeBranch(branch).pipe(Effect.mapError(() => new SourceError({ reason: "invalid-source" })));
        const checked = yield* sourceFiles(files);
        const ordered = [...checked].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const createdAt = Date.now();
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* create(code);
            // created_at stays out of the id: a retried commit of the same
            // content, parent and message is the same commit, not a duplicate row.
            const commit = yield* Effect.promise(() =>
              commitId({ code, parent: expected, files: ordered, message }),
            );
            yield* sql`
              insert into puffle_executor_source_commits
                (org_id, code, commit_id, parent, author, message, files, created_at)
              values (${orgId}, ${code}, ${commit}, ${expected}, ${AUTHOR}, ${message}, ${JSON.stringify(ordered)}::jsonb, ${createdAt})
              on conflict do nothing
            `;
            // Compare-and-swap on the rows actually written: a first commit may only
            // create the branch, a later one may only move it from `expected`.
            const moved = expected === null
              ? yield* sql`
                  insert into puffle_executor_source_refs (org_id, code, branch, commit_id)
                  values (${orgId}, ${code}, ${name}, ${commit})
                  on conflict do nothing
                  returning commit_id
                `
              : yield* sql`
                  update puffle_executor_source_refs set commit_id = ${commit}
                  where org_id = ${orgId} and code = ${code} and branch = ${name} and commit_id = ${expected}
                  returning commit_id
                `;
            // Failing here rolls back the commit row with the transaction.
            if (moved.length === 0) return yield* new SourceError({ reason: "conflict" });
            return SourceCommit.make(commit);
          }),
        );
      }).pipe(Effect.mapError((error) => (Schema.is(SourceError)(error) ? error : storageFailure()))),

    // Executor's Git clone and push endpoints; Puffle does not expose them.
    request: () => Effect.succeed(new Response(null, { status: 404 })),
  };
};
