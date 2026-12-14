import crypto from "node:crypto";
import type {PoolClient} from "pg";
import { query, transaction } from "../db";
import { MemoryFiles } from "../files";
import { parseFrontMatter } from "../frontmatter";
import { isTranscriptPath, transcriptPathPattern } from "../paths";
import { packageOfPath } from "../packages";

/** What a document is, which is also what a memory search filters on: a package note or a transcript. */
export type DocumentKind = "note" | "transcript";

export interface IndexResult {
  indexed: number;
  removed: number;
  unchanged: number;
  documents: number;
}

interface SourceDocument {
  /** The document key inside the org's namespace. */
  path: string;
  kind: DocumentKind;
  content: string;
  sourceUpdatedAt: string;
}

interface ParsedDocument extends Omit<SourceDocument, "content"> {
  title: string;
  date: string | null;
  sha256: string;
  tags: [string, string][];
  chunks: { lineStart: number; lineEnd: number; body: string }[];
}

function classify(path: string): DocumentKind | null {
  if (isTranscriptPath(path)) return "transcript";
  if (packageOfPath(path) && path.endsWith(".md")) return "note";
  return null;
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function parseDocument(document: SourceDocument): ParsedDocument {
  const front = parseFrontMatter(document.content);
  const lines = document.content.split("\n");
  const bodyStart = front.lineCount;
  const name = baseName(document.path);
  const heading = lines.slice(bodyStart).find((line) => /^#\s+\S/.test(line));
  const fallbackTitle = heading ? heading.replace(/^#\s+/, "").trim() : name.replace(/\.md$/, "");
  const titleField = front.fields.title;
  const title = typeof titleField === "string" && titleField.trim() ? titleField.trim() : fallbackTitle;
  const dateField = front.fields.date;
  const date = typeof dateField === "string" && dateField ? dateField : null;

  const tags: [string, string][] = [];
  for (const [key, value] of Object.entries(front.fields)) {
    if (key === "title") continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item) tags.push([key, String(item)]);
    }
  }

  const chunks: { lineStart: number; lineEnd: number; body: string }[] = [];
  let start = -1;
  for (let i = bodyStart; i <= lines.length; i += 1) {
    const blank = i === lines.length || !(lines[i] ?? "").trim();
    if (!blank && start === -1) start = i;
    if (blank && start !== -1) {
      chunks.push({ lineStart: start + 1, lineEnd: i, body: lines.slice(start, i).join("\n") });
      start = -1;
    }
  }

  return {
    path: document.path,
    kind: document.kind,
    sourceUpdatedAt: document.sourceUpdatedAt,
    title,
    date,
    sha256: crypto.createHash("sha256").update(document.content).digest("hex"),
    tags,
    chunks
  };
}

/**
 * Incremental by content hash: unchanged documents keep their rows, changed or
 * new ones are replaced, and documents whose source row disappeared are
 * removed. The whole pass is one transaction, so search never sees a half-built
 * index.
 */
export async function indexMemory(
  files: MemoryFiles,
  now: Date = new Date(),
  paths?: readonly string[]
): Promise<IndexResult> {
  return transaction(client => indexMemoryWithClient(client,files.orgId,now,paths));
}

/** Rebuild the derived index inside an operator's existing tenant transaction.
 * Source revisions and index changes then commit atomically during migration. */
export async function indexMemoryWithClient(
  client: Pick<PoolClient,"query">,
  orgId: string,
  now: Date = new Date(),
  paths?: readonly string[]
): Promise<IndexResult> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(orgId)) throw new Error("Invalid memory index scope.");
    // Serialize rebuilds with per-transcript refreshes, then read the latest
    // source. An older index pass must never overwrite a newer turn's index.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory-index:${orgId}`]);
    const sources = await client.query<{ path: string; content: string; source_updated_at: string }>(
      `SELECT path, content, updated_at::text AS source_updated_at FROM memory_files WHERE org_id = $1
       ${paths === undefined ? "" : "AND path = ANY($2)"} ORDER BY path`,
      paths === undefined ? [orgId] : [orgId, [...paths]]
    );
    const parsed = sources.rows.flatMap((source) => {
      const kind = classify(source.path);
      return kind ? [parseDocument({
        path: source.path,
        content: source.content,
        kind,
        sourceUpdatedAt: source.source_updated_at
      })] : [];
    });
    const existing = new Map<string, { sha256: string; sourceUpdatedAt: string | null }>();
    const priorRows = await client.query<{ path: string; sha256: string; source_updated_at: string | null }>(
      `SELECT path, sha256, source_updated_at::text AS source_updated_at FROM memory_documents WHERE org_id = $1
       ${paths === undefined ? "" : "AND path = ANY($2)"}`,
      paths === undefined ? [orgId] : [orgId, [...paths]]
    );
    for (const row of priorRows.rows) {
      existing.set(row.path, { sha256: row.sha256, sourceUpdatedAt: row.source_updated_at });
    }

    const seen = new Set<string>();
    let indexed = 0;
    let unchanged = 0;
    for (const document of parsed) {
      seen.add(document.path);
      const prior = existing.get(document.path);
      if (prior?.sha256 === document.sha256) {
        if (prior.sourceUpdatedAt !== document.sourceUpdatedAt) {
          await client.query(
            `UPDATE memory_documents SET indexed_at = $3, source_updated_at = $4
             WHERE org_id = $1 AND path = $2`,
            [orgId, document.path, now.toISOString(), document.sourceUpdatedAt]
          );
        }
        unchanged += 1;
        continue;
      }
      await client.query("DELETE FROM memory_chunks WHERE org_id = $1 AND path = $2", [orgId, document.path]);
      await client.query("DELETE FROM memory_tags WHERE org_id = $1 AND path = $2", [orgId, document.path]);
      await client.query(
        `INSERT INTO memory_documents (org_id, path, kind, title, date, sha256, indexed_at, source_updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (org_id, path) DO UPDATE SET kind = excluded.kind, title = excluded.title,
           date = excluded.date, sha256 = excluded.sha256, indexed_at = excluded.indexed_at,
           source_updated_at = excluded.source_updated_at`,
        [orgId, document.path, document.kind, document.title, document.date, document.sha256,
          now.toISOString(), document.sourceUpdatedAt]
      );
      for (const [key, value] of document.tags) {
        await client.query(
          "INSERT INTO memory_tags (org_id, path, key, value) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [orgId, document.path, key, value]
        );
      }
      for (const chunk of document.chunks) {
        await client.query(
          `INSERT INTO memory_chunks (org_id, path, kind, line_start, line_end, title, body)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [orgId, document.path, document.kind, chunk.lineStart, chunk.lineEnd, document.title, chunk.body]
        );
      }
      indexed += 1;
    }

    let removed = 0;
    for (const stalePath of existing.keys()) {
      if (seen.has(stalePath)) continue;
      await client.query("DELETE FROM memory_documents WHERE org_id = $1 AND path = $2", [orgId, stalePath]);
      await client.query("DELETE FROM memory_chunks WHERE org_id = $1 AND path = $2", [orgId, stalePath]);
      await client.query("DELETE FROM memory_tags WHERE org_id = $1 AND path = $2", [orgId, stalePath]);
      removed += 1;
    }

    return { indexed, removed, unchanged, documents: parsed.length };
}

/**
 * Repair one bounded batch before search. Documents that could affect the
 * current query come first, so an unrelated legacy backlog cannot hide a
 * relevant transcript. The return value says every stale query candidate is
 * repaired; unrelated archives may continue backfilling on later searches.
 */
export async function backfillTranscriptIndex(orgId: string, queryText: string): Promise<boolean> {
  const batchSize = 50;
  const stale = await query<{ pending: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM memory_files f
       LEFT JOIN memory_documents d ON d.org_id = f.org_id AND d.path = f.path
       WHERE f.org_id = $1 AND f.path ~ $2
         AND (d.path IS NULL OR d.source_updated_at IS NULL OR d.source_updated_at <> f.updated_at)
     ) AS pending`,
    [orgId, transcriptPathPattern.source]
  );
  if (!stale[0]?.pending) return true;

  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`memory-index:${orgId}`]);
    const pending = await client.query<{ path: string; query_match: boolean }>(
      `WITH query_terms AS (
         SELECT term, to_tsquery('simple', quote_literal(term)) AS query
         FROM unnest(tsvector_to_array(to_tsvector('english', $3))) AS term
       ), term_count AS (
         SELECT count(*)::integer AS value FROM query_terms
       ), stale AS (
         SELECT f.path, to_tsvector('english', f.content) AS source_tsv
         FROM memory_files f
         LEFT JOIN memory_documents d ON d.org_id = f.org_id AND d.path = f.path
         WHERE f.org_id = $1 AND f.path ~ $2
           AND (d.path IS NULL OR d.source_updated_at IS NULL OR d.source_updated_at <> f.updated_at)
       ), coverage AS (
         SELECT stale.path, term_count.value AS terms,
           (SELECT count(*)::integer FROM query_terms q WHERE stale.source_tsv @@ q.query) AS source_coverage,
           (SELECT count(*)::integer FROM query_terms q WHERE EXISTS (
             SELECT 1 FROM memory_chunks c
             WHERE c.org_id = $1 AND c.path = stale.path AND c.tsv @@ q.query
           )) AS indexed_coverage
         FROM stale CROSS JOIN term_count
       ), prioritized AS (
         SELECT path,
           terms > 0 AND (
             source_coverage = terms OR indexed_coverage = terms
             OR (terms >= 4 AND (
               source_coverage >= ceil(terms / 2.0) OR indexed_coverage >= ceil(terms / 2.0)
             ))
           ) AS query_match
         FROM coverage
       )
       SELECT path, query_match FROM prioritized
       ORDER BY query_match DESC, path LIMIT $4`,
      [orgId, transcriptPathPattern.source, queryText, batchSize + 1]
    );
    const paths = pending.rows.slice(0, batchSize).map(row => row.path);
    if (paths.length) await indexMemory(new MemoryFiles(orgId), new Date(), paths);
    return pending.rows.length <= batchSize || pending.rows[batchSize]?.query_match !== true;
  });
}
