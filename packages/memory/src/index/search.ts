import { query } from "../db";
import { backfillTranscriptIndex, type DocumentKind } from "./indexer";

export class TranscriptIndexBackfillPendingError extends Error {
  constructor() {
    super("Conversation indexing is still in progress. Repeat this search from offset 0 before concluding that history is missing.");
    this.name = "TranscriptIndexBackfillPendingError";
  }
}

export interface SearchFilters {
  /** Front matter filters: each entry requires `key: value` on the document. */
  tags?: Record<string, string>;
  kind?: DocumentKind;
  dateFrom?: string;
  dateTo?: string;
  /** Keep partial candidates when the caller still needs to check visibility. */
  includePartialMatches?: boolean;
}

export interface SearchHit {
  path: string;
  kind: string;
  title: string;
  lineStart: number;
  lineEnd: number;
  snippet: string;
  rank: number;
}

/**
 * Ranked full-text search over the chunk index. Terms may occur in different
 * chunks of one document; coverage is aggregated by path before the best
 * matching chunk from each document is returned.
 */
export async function searchMemory(
  orgId: string,
  queryText: string,
  filters: SearchFilters = {},
  limit = 10,
  offset = 0
): Promise<SearchHit[]> {
  if (!queryText.trim()) return [];
  if (filters.kind !== "note" && !await backfillTranscriptIndex(orgId, queryText)) {
    throw new TranscriptIndexBackfillPendingError();
  }
  const conditions = ["c.org_id = $1", "c.tsv @@ q.query"];
  const parameters: unknown[] = [orgId, queryText];
  for (const [key, value] of Object.entries(filters.tags ?? {})) {
    parameters.push(key, value);
    conditions.push(
      `EXISTS (SELECT 1 FROM memory_tags t WHERE t.org_id = c.org_id AND t.path = c.path
               AND t.key = $${parameters.length - 1} AND t.value = $${parameters.length})`
    );
  }
  if (filters.kind) {
    parameters.push(filters.kind);
    conditions.push(`c.kind = $${parameters.length}`);
  }
  if (filters.dateFrom) {
    parameters.push(filters.dateFrom);
    conditions.push(
      `EXISTS (SELECT 1 FROM memory_documents d WHERE d.org_id = c.org_id AND d.path = c.path AND d.date >= $${parameters.length})`
    );
  }
  if (filters.dateTo) {
    parameters.push(filters.dateTo);
    conditions.push(
      `EXISTS (SELECT 1 FROM memory_documents d WHERE d.org_id = c.org_id AND d.path = c.path AND d.date <= $${parameters.length})`
    );
  }
  const partialMatchesParameter = parameters.push(filters.includePartialMatches === true);
  parameters.push(limit, offset);

  const rows = await query<{
    path: string;
    kind: string;
    title: string;
    line_start: number;
    line_end: number;
    snippet: string;
    rank: number;
  }>(
     `WITH query_terms AS (
       SELECT term, to_tsquery('simple', quote_literal(term)) AS query
       FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS term
     ), headline_query AS (
       SELECT to_tsquery('simple', string_agg(quote_literal(term), ' | ')) AS query FROM query_terms
     ), matches AS (
       SELECT c.*, q.term, ts_rank(c.tsv, q.query) AS term_rank
       FROM memory_chunks c CROSS JOIN query_terms q
       WHERE ${conditions.join(" AND ")}
     ), ranked AS (
       SELECT path, count(DISTINCT term) AS coverage, max(term_rank) AS rank
       FROM matches GROUP BY path
     ), qualified AS (
       SELECT * FROM ranked
       WHERE coverage = (SELECT count(*) FROM query_terms)
          OR ((SELECT count(*) FROM query_terms) >= 4
              AND coverage >= ceil((SELECT count(*) FROM query_terms) / 2.0)
              AND ($${partialMatchesParameter} OR NOT EXISTS (
                SELECT 1 FROM ranked WHERE coverage = (SELECT count(*) FROM query_terms)
              )))
     ), matching_chunks AS (
       SELECT DISTINCT path, kind, title, line_start, line_end, body FROM matches
     ), best AS (
       SELECT path, kind, title, min(line_start) AS line_start, max(line_end) AS line_end,
              string_agg(
                ts_headline('english', body, (SELECT query FROM headline_query),
                  'StartSel=[, StopSel=], HighlightAll=true'),
                ' … ' ORDER BY line_start
              ) AS snippet
       FROM matching_chunks GROUP BY path, kind, title
     )
     SELECT b.path, b.kind, b.title, b.line_start, b.line_end,
            b.snippet,
            r.rank
     FROM qualified r JOIN best b USING (path)
     ORDER BY r.coverage DESC, r.rank DESC, b.path, b.line_start
     LIMIT $${parameters.length - 1} OFFSET $${parameters.length}`,
    parameters
  );
  return rows.map((row) => ({
    path: row.path,
    kind: row.kind,
    title: row.title,
    lineStart: row.line_start,
    lineEnd: row.line_end,
    snippet: row.snippet,
    rank: Number(row.rank)
  }));
}
