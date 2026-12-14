import { query } from "./db";
import { assertMemoryPath } from "./paths";

/**
 * The authoritative store: one row per memory document, scoped to an org. This
 * is what the filesystem used to be, so reads and writes stay whole-document
 * and the org id is never optional.
 */
export class MemoryFiles {
  readonly orgId: string;

  constructor(orgId: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) throw new Error(`invalid org id: ${orgId}`);
    this.orgId = orgId;
  }

  async read(relPath: string): Promise<string | null> {
    const rows = await query<{ content: string }>(
      "SELECT content FROM memory_files WHERE org_id = $1 AND path = $2",
      [this.orgId, assertMemoryPath(relPath)]
    );
    return rows[0]?.content ?? null;
  }

  async exists(relPath: string): Promise<boolean> {
    return (await this.read(relPath)) != null;
  }

  async write(relPath: string, content: string): Promise<string> {
    await query(
      `INSERT INTO memory_files (org_id, path, content, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id, path) DO UPDATE SET content = excluded.content, updated_at = now()`,
      [this.orgId, assertMemoryPath(relPath), content]
    );
    return relPath;
  }

  /** Creates the document only when it is absent, for seeding. Returns true when written. */
  async writeIfMissing(relPath: string, content: string): Promise<boolean> {
    const rows = await query<{ path: string }>(
      `INSERT INTO memory_files (org_id, path, content, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id, path) DO NOTHING RETURNING path`,
      [this.orgId, assertMemoryPath(relPath), content]
    );
    return rows.length > 0;
  }

  /**
   * Appends in one statement so two turns writing the same transcript cannot
   * lose an entry: the row is read and rewritten inside postgres, not here.
   */
  async append(relPath: string, suffix: string, whenMissing: string): Promise<string> {
    await query(
      `INSERT INTO memory_files (org_id, path, content, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id, path) DO UPDATE
         SET content = memory_files.content ||
               CASE WHEN right(memory_files.content, 1) = E'\\n' THEN '' ELSE E'\\n' END || $4,
             updated_at = now()`,
      [this.orgId, assertMemoryPath(relPath), whenMissing, suffix]
    );
    return relPath;
  }

  async list(prefix?: string): Promise<{ path: string; updatedAt: Date }[]> {
    const rows = prefix
      ? await query<{ path: string; updated_at: Date }>(
          "SELECT path, updated_at FROM memory_files WHERE org_id = $1 AND path LIKE $2 ORDER BY path",
          [this.orgId, `${prefix}%`]
        )
      : await query<{ path: string; updated_at: Date }>(
          "SELECT path, updated_at FROM memory_files WHERE org_id = $1 ORDER BY path",
          [this.orgId]
        );
    return rows.map((row) => ({ path: row.path, updatedAt: row.updated_at }));
  }

  async readAll(paths: readonly string[]): Promise<Map<string, string>> {
    if (!paths.length) return new Map();
    const rows = await query<{ path: string; content: string }>(
      "SELECT path, content FROM memory_files WHERE org_id = $1 AND path = ANY($2)",
      [this.orgId, [...paths]]
    );
    return new Map(rows.map((row) => [row.path, row.content]));
  }
}

/** Lists the orgs that have any memory at all, for the nightly sweep. */
export async function listMemoryOrgs(): Promise<string[]> {
  const rows = await query<{ org_id: string }>("SELECT DISTINCT org_id FROM memory_files ORDER BY org_id");
  return rows.map((row) => row.org_id);
}
