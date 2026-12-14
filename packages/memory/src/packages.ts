import { currentConnectionString, query, transaction } from "./db";
import { recentlyProvisioned, rememberProvisioned } from "./provision-cache";
import { parseFrontMatter } from "./frontmatter";
import { assertMemoryPath, TRANSCRIPT_DIR } from "./paths";
import { redactSensitiveText, scanMemoryText } from "./safety";
import { MemoryFiles } from "./files";
import { quarantine } from "./notes";
import { searchMemory, type SearchFilters, type SearchHit } from "./index/search";

/**
 * Memory is a set of packages, one per resource the agent learns about: the
 * organization, each member, each automation, each connected service. A
 * package is a flat set of markdown notes under one `index.md`, and the
 * package is the unit of visibility: a turn mounts the packages its verified
 * caller may see and nothing else exists for it.
 *
 * `connections` is the one wildcard: mounting it mounts every
 * `connections/<key>/` package the org has and lets a new one be created by
 * writing its index. The connected services themselves live in the executor,
 * so the memory side cannot enumerate them ahead of a turn; the agent names
 * the service it is working with, and the notes follow that name.
 *
 * Packages are path prefixes inside `memory_files`, so the store stays one
 * org-keyed table. Every write is a revision, kept in full, and a write that
 * names a stale revision is refused as a conflict with the current content
 * attached, so two turns editing one note cannot lose each other's work.
 */
export type MemoryPackage =
  | { kind: "org" }
  | { kind: "user"; clerkUserId: string }
  | { kind: "automation"; automationId: string }
  | { kind: "connection"; connectionKey: string }
  | { kind: "connections" };

export interface MountedPackage {
  package: MemoryPackage;
  writable: boolean;
}

export const NOTE_TYPES = ["definition", "entity", "feedback", "workflow"] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

export const INDEX_FILE = "index.md";
export const MAX_NOTE_LINES = 200;
export const MAX_NOTE_CHARS = 16_384;
export const MAX_DESCRIPTION_CHARS = 200;
/** Injected indexes are cut here; the header says so, the stored copy is untouched. */
export const INDEX_INJECTION_CHARS = 12_000;
export const SEARCH_LIMIT = 50;

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SEGMENT_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

export function packagePrefix(pkg: MemoryPackage): string {
  switch (pkg.kind) {
    case "org":
      return "org/";
    case "user":
      return `users/${assertKey(pkg.clerkUserId, "clerk user id")}/`;
    case "automation":
      return `automations/${assertKey(pkg.automationId, "automation id")}/`;
    case "connection":
      return `connections/${assertKey(pkg.connectionKey, "connection key")}/`;
    case "connections":
      return "connections/";
  }
}

export function packageLabel(pkg: MemoryPackage): string {
  return packagePrefix(pkg).slice(0, -1);
}

function assertKey(value: string, what: string): string {
  if (!KEY_PATTERN.test(value)) throw new Error(`invalid ${what}: ${value}`);
  return value;
}

export function samePackage(a: MemoryPackage, b: MemoryPackage): boolean {
  return packagePrefix(a) === packagePrefix(b);
}

/** The package a path belongs to, or null when it is outside every package. */
export function packageOfPath(path: string): MemoryPackage | null {
  const [head, second] = path.split("/");
  if (head === "org") return { kind: "org" };
  if (!second || !KEY_PATTERN.test(second)) return null;
  if (head === "users") return { kind: "user", clerkUserId: second };
  if (head === "automations") return { kind: "automation", automationId: second };
  if (head === "connections") return { kind: "connection", connectionKey: second };
  return null;
}

/** Whether a mount grants access to a package: the same package, or the connections wildcard over one connection. */
export function mountCovers(mount: MountedPackage, pkg: MemoryPackage): boolean {
  if (samePackage(mount.package, pkg)) return true;
  return mount.package.kind === "connections" && pkg.kind === "connection";
}

export interface NoteFrontmatter {
  description: string;
  type?: NoteType;
  resource_description?: string;
  plugin?: string;
}

export interface MemoryNote {
  path: string;
  content: string;
  frontmatter: NoteFrontmatter | null;
  revision: number;
  updatedAt: string;
}

export interface PackageTreeEntry {
  path: string;
  description: string | null;
  type: NoteType | null;
  plugin?: string;
  revision: number;
  updatedAt: string;
  /** Notes not linked from index.md, and index links to notes that do not exist, surface here. */
  warnings: string[];
}

export interface PackageTree {
  package: MemoryPackage;
  label: string;
  writable: boolean;
  entries: PackageTreeEntry[];
}

export type WriteResult =
  | { outcome: "written"; path: string; revision: number }
  | { outcome: "unchanged"; path: string; revision: number }
  | { outcome: "conflict"; path: string; currentRevision: number; currentContent: string; detail: string }
  | { outcome: "validation_failed"; path: string; errors: string[] }
  | { outcome: "not_mounted"; path: string; detail: string }
  | { outcome: "blocked"; path: string; reason: string; quarantinePath: string };

export interface SearchLine {
  path: string;
  line: number;
  text: string;
}

export interface WriteOptions {
  /** Required when the path already exists; the revision the caller read. */
  expectedRevision?: number;
  reason: string;
  actor: string;
}

export interface Revision {
  revision: number;
  reason: string;
  actor: string;
  writtenAt: string;
}

/** Splits a note into frontmatter fields and the body that follows the closing fence. */
export function parseNote(content: string): { frontmatter: NoteFrontmatter | null; body: string; errors: string[] } {
  const errors: string[] = [];
  const front = parseFrontMatter(content);
  if (front.lineCount === 0) {
    return { frontmatter: null, body: content, errors: ["frontmatter is required: start the file with a --- block"] };
  }
  const description = front.fields.description;
  const type = front.fields.type;
  const resource = front.fields.resource_description;
  const frontmatter: NoteFrontmatter = { description: typeof description === "string" ? description.trim() : "" };
  if (!frontmatter.description) errors.push("frontmatter needs a one-line `description`");
  else if (frontmatter.description.length > MAX_DESCRIPTION_CHARS) {
    errors.push(`description is ${frontmatter.description.length} chars; keep it under ${MAX_DESCRIPTION_CHARS}`);
  }
  if (typeof type === "string" && type) {
    if ((NOTE_TYPES as readonly string[]).includes(type)) frontmatter.type = type as NoteType;
    else errors.push(`type must be one of ${NOTE_TYPES.join(", ")}, not \`${type}\``);
  }
  if (typeof resource === "string" && resource.trim()) frontmatter.resource_description = resource.trim();
  const plugin = front.fields.plugin;
  if (plugin !== undefined) {
    if (typeof plugin === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(plugin)) frontmatter.plugin = plugin;
    else errors.push("plugin must be a canonical lowercase integration name");
  }
  const body = content.split("\n").slice(front.lineCount).join("\n");
  return { frontmatter, body, errors };
}

/**
 * The rules a note has to meet before it is stored, independent of what the
 * index says about it. Package-level rules (linked from the index) live in
 * `MemoryPackages.write` because they need the index.
 */
export function validateNoteContent(path: string, content: string): string[] {
  const errors: string[] = [];
  const isIndex = path.endsWith(`/${INDEX_FILE}`);
  if (content.length > MAX_NOTE_CHARS) errors.push(`note is ${content.length} chars; keep it under ${MAX_NOTE_CHARS}`);
  const lineCount = content.replace(/\n$/, "").split("\n").length;
  if (lineCount > MAX_NOTE_LINES) errors.push(`note is ${lineCount} lines; keep it under ${MAX_NOTE_LINES}, one topic per note`);
  const parsed = parseNote(content);
  errors.push(...parsed.errors);
  if (parsed.frontmatter) {
    if (!isIndex && !parsed.frontmatter.type) errors.push(`a note needs \`type\`: one of ${NOTE_TYPES.join(", ")}`);
    if (isIndex && parsed.frontmatter.type) errors.push("index.md takes no `type`");
  }
  const firstLine = parsed.body.split("\n").find((line) => line.trim().length > 0);
  if (firstLine === undefined) errors.push("note body is empty");
  else if (!/^#\s+\S/.test(firstLine)) errors.push("note body must start with a `# Title` heading");
  return errors;
}

/** Relative markdown link targets inside a package: `[label](slug.md)`, `[label](folder/slug.md)`. */
export function indexLinkTargets(indexContent: string): Set<string> {
  const targets = new Set<string>();
  for (const match of indexContent.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) {
    const target = (match[1] ?? "").replace(/^\.\//, "");
    if (!target || target.startsWith("/") || /^[a-z]+:/i.test(target) || target.includes("..")) continue;
    targets.add(target);
  }
  return targets;
}

function assertPackagePath(path: string): { pkg: MemoryPackage; relative: string } {
  assertMemoryPath(path);
  const pkg = packageOfPath(path);
  if (!pkg) throw new Error(`path is outside every memory package: ${path}`);
  const relative = path.slice(packagePrefix(pkg).length);
  const segments = relative.split("/");
  if (segments.length === 0 || segments.length > 3) throw new Error(`notes nest at most two folders deep: ${path}`);
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    const name = last ? segment.replace(/\.md$/, "") : segment;
    if (!SEGMENT_PATTERN.test(name) || (last && !segment.endsWith(".md"))) {
      throw new Error(`note paths are lowercase slugs ending in .md: ${path}`);
    }
  });
  return { pkg, relative };
}

export function indexPath(pkg: MemoryPackage): string {
  return `${packagePrefix(pkg)}${INDEX_FILE}`;
}

export function seedIndex(pkg: MemoryPackage): string {
  const about = pkg.kind === "org"
    ? { description: "What this workspace is, how it works, and what everyone here shares.", heading: "Workspace", body: "Shared facts about this organization: what it does, its conventions, its teams, the services it uses, and the terms it uses. Personal facts about one member belong in that member's own package, not here." }
    : pkg.kind === "user"
      ? { description: "Who this person is, how they like to work, and what they have taught puffle.", heading: "About this person", body: "Their role, preferences for how work is done and reported, corrections they have given, and workflows they walked puffle through. Nothing here is shared with other members." }
      : pkg.kind === "connection"
        ? { description: `What puffle has learned about the ${pkg.connectionKey} connection.`, heading: `About ${pkg.connectionKey}`, body: "How this workspace uses the service: the accounts, projects and repositories that matter, naming conventions, quirks of its API or permissions, and the steps that worked. Never a credential. This is historical memory, not proof that the service is currently connected, authorized, or available." }
        : { description: "What this agent does and what running it has taught puffle.", heading: "About this agent", body: "Its purpose, the systems it touches, quirks found while running it, and the steps that worked." };
  return [
    "---",
    `description: ${about.description}`,
    "---",
    `# ${about.heading}`,
    "",
    about.body,
    "",
    "## Notes",
    "",
    "No notes yet. Link each note here as a bullet: its title, the file it lives in, and one line on what it holds.",
    ""
  ].join("\n");
}

/** Seeds a runtime-confirmed package without exposing package creation to a model. */
export async function ensureConnectionPackage(orgId: string, connectionKey: string): Promise<boolean> {
  if (!KEY_PATTERN.test(connectionKey)) throw new Error(`invalid connection key: ${connectionKey}`);
  const pkg: MemoryPackage = { kind: "connection", connectionKey };
  const path = indexPath(pkg);
  const content = seedIndex(pkg);
  const rows = await query<{ path: string }>(
    `INSERT INTO memory_files (org_id, path, content, revision, updated_at) VALUES ($1, $2, $3, 1, now())
     ON CONFLICT (org_id, path) DO NOTHING RETURNING path`, [orgId, path, content]
  );
  if (rows.length > 0) await query(
    `INSERT INTO memory_revisions (org_id, path, revision, content, reason, actor)
     VALUES ($1, $2, 1, $3, 'seed', 'system:connection') ON CONFLICT DO NOTHING`, [orgId, path, content]
  );
  return rows.length > 0;
}

interface FileRow {
  path: string;
  content: string;
  revision: number;
  updated_at: Date;
}

export class MemoryPackages {
  readonly orgId: string;
  readonly mounted: readonly MountedPackage[];
  private readonly now: () => Date;

  constructor(orgId: string, mounted: readonly MountedPackage[], options: { now?: () => Date } = {}) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) throw new Error(`invalid org id: ${orgId}`);
    if (mounted.length === 0) throw new Error("a memory view mounts at least one package");
    this.orgId = orgId;
    this.mounted = mounted;
    this.now = options.now ?? (() => new Date());
  }

  mountOf(path: string): MountedPackage | null {
    const pkg = packageOfPath(path);
    if (!pkg) return null;
    const mount = this.mounted.find((mount) => mountCovers(mount, pkg));
    return mount ? { package: pkg, writable: mount.writable } : null;
  }

  /**
   * The concrete packages behind the mounts: a `connections` mount stands for
   * every `connections/<key>/` package that has a file, in path order.
   */
  async resolveMounts(): Promise<MountedPackage[]> {
    if (!this.mounted.some((mount) => mount.package.kind === "connections")) return this.resolveMountsWith([]);
    const rows = await query<{ path: string }>(
      "SELECT DISTINCT split_part(path, '/', 2) AS path FROM memory_files WHERE org_id = $1 AND path LIKE 'connections/%' ORDER BY 1",
      [this.orgId]
    );
    return this.resolveMountsWith(rows.map((row) => row.path));
  }

  private resolveMountsWith(connectionKeys: readonly string[]): MountedPackage[] {
    const resolved: MountedPackage[] = [];
    for (const mount of this.mounted) {
      if (mount.package.kind !== "connections") {
        resolved.push(mount);
        continue;
      }
      for (const key of connectionKeys) {
        if (!KEY_PATTERN.test(key)) continue;
        const pkg: MemoryPackage = { kind: "connection", connectionKey: key };
        if (!resolved.some((entry) => samePackage(entry.package, pkg))) resolved.push({ package: pkg, writable: mount.writable });
      }
    }
    return resolved;
  }

  /**
   * Every mounted package gets an index.md so the first turn has something to
   * read and link from. One existence read answers the steady state; the seed
   * inserts only run for the packages that are actually missing.
   */
  async provision(): Promise<void> {
    const seeds = this.mounted
      .filter((mount) => mount.writable && mount.package.kind !== "connections")
      .map((mount) => ({ path: indexPath(mount.package), content: seedIndex(mount.package) }));
    if (seeds.length === 0) return;
    const key = [currentConnectionString(), this.orgId, ...seeds.map((seed) => seed.path).sort()].join("\0");
    if (recentlyProvisioned(key)) return;
    await this.provisionSeeds(seeds);
    rememberProvisioned(key);
  }

  private async provisionSeeds(seeds: ReadonlyArray<{ path: string; content: string }>): Promise<void> {
    // A file without its seed revision is a half-written provision, so the
    // existence read joins revision 1: files missing either row are re-seeded.
    const existing = await query<{ path: string; has_revision: boolean }>(
      `SELECT f.path, (r.path IS NOT NULL) AS has_revision
         FROM memory_files f
         LEFT JOIN memory_revisions r
           ON r.org_id = f.org_id AND r.path = f.path AND r.revision = 1
        WHERE f.org_id = $1 AND f.path = ANY($2)`,
      [this.orgId, seeds.map((seed) => seed.path)]
    );
    const seeded = new Map(existing.map((row) => [row.path, row.has_revision]));
    const missingFiles = seeds.filter((seed) => !seeded.has(seed.path));
    const missingRevisions = seeds.filter((seed) => seeded.get(seed.path) === false);
    if (missingFiles.length === 0 && missingRevisions.length === 0) return;
    if (missingFiles.length > 0) {
      await query(
        `INSERT INTO memory_files (org_id, path, content, revision, updated_at)
         SELECT $1, path, content, 1, now() FROM unnest($2::text[], $3::text[]) AS seed(path, content)
         ON CONFLICT (org_id, path) DO NOTHING`,
        [this.orgId, missingFiles.map((seed) => seed.path), missingFiles.map((seed) => seed.content)]
      );
    }
    const revisionSeeds = [...missingFiles, ...missingRevisions];
    await query(
      `INSERT INTO memory_revisions (org_id, path, revision, content, reason, actor)
       SELECT $1, path, 1, content, 'seed', 'system' FROM unnest($2::text[], $3::text[]) AS seed(path, content)
       ON CONFLICT DO NOTHING`,
      [this.orgId, revisionSeeds.map((seed) => seed.path), revisionSeeds.map((seed) => seed.content)]
    );
  }

  private async rowsUnder(prefix: string): Promise<FileRow[]> {
    return query<FileRow>(
      `SELECT path, content, revision, updated_at FROM memory_files
       WHERE org_id = $1 AND path LIKE $2 ORDER BY path`,
      [this.orgId, `${escapeLike(prefix)}%`]
    );
  }

  async tree(): Promise<PackageTree[]> {
    const mounts = await this.resolveMounts();
    if (mounts.length === 0) return [];
    const prefixes = mounts.map((mount) => packagePrefix(mount.package));
    // Every package in one read, rather than one read per package in turn.
    const all = await query<FileRow>(
      `SELECT path, content, revision, updated_at FROM memory_files
       WHERE org_id = $1 AND path LIKE ANY($2::text[]) ORDER BY path`,
      [this.orgId, prefixes.map((prefix) => `${escapeLike(prefix)}%`)]
    );
    const trees: PackageTree[] = [];
    for (const [position, mount] of mounts.entries()) {
      const prefix = prefixes[position]!;
      const rows = all.filter((row) => row.path.startsWith(prefix));
      const index = rows.find((row) => row.path === `${prefix}${INDEX_FILE}`);
      const linked = index ? indexLinkTargets(index.content) : new Set<string>();
      const present = new Set(rows.map((row) => row.path.slice(prefix.length)));
      const entries: PackageTreeEntry[] = rows.map((row) => {
        const relative = row.path.slice(prefix.length);
        const parsed = parseNote(row.content);
        const warnings: string[] = [];
        if (relative !== INDEX_FILE && !linked.has(relative)) warnings.push("not linked from index.md");
        if (relative === INDEX_FILE) {
          for (const target of linked) if (!present.has(target)) warnings.push(`links to missing note ${target}`);
        }
        return {
          path: row.path,
          description: parsed.frontmatter?.description ?? null,
          type: parsed.frontmatter?.type ?? null,
          ...(parsed.frontmatter?.plugin === undefined ? {} : { plugin: parsed.frontmatter.plugin }),
          revision: row.revision,
          updatedAt: row.updated_at.toISOString(),
          warnings
        };
      });
      trees.push({ package: mount.package, label: packageLabel(mount.package), writable: mount.writable, entries });
    }
    return trees;
  }

  async read(path: string): Promise<MemoryNote | null> {
    if (!this.mountOf(path)) return null;
    const rows = await query<FileRow>(
      "SELECT path, content, revision, updated_at FROM memory_files WHERE org_id = $1 AND path = $2",
      [this.orgId, assertMemoryPath(path)]
    );
    const row = rows[0];
    if (!row) return null;
    return { path: row.path, content: row.content, frontmatter: parseNote(row.content).frontmatter, revision: row.revision, updatedAt: row.updated_at.toISOString() };
  }

  /** Every note in one mounted package, for the dreamer and the console. */
  async readPackage(pkg: MemoryPackage): Promise<MemoryNote[]> {
    if (pkg.kind === "connections" || !this.mounted.some((mount) => mountCovers(mount, pkg))) return [];
    const rows = await this.rowsUnder(packagePrefix(pkg));
    return rows.map((row) => ({ path: row.path, content: row.content, frontmatter: parseNote(row.content).frontmatter, revision: row.revision, updatedAt: row.updated_at.toISOString() }));
  }

  async revisions(path: string): Promise<Revision[]> {
    if (!this.mountOf(path)) return [];
    const rows = await query<{ revision: number; reason: string; actor: string; written_at: Date }>(
      "SELECT revision, reason, actor, written_at FROM memory_revisions WHERE org_id = $1 AND path = $2 ORDER BY revision DESC",
      [this.orgId, assertMemoryPath(path)]
    );
    return rows.map((row) => ({ revision: row.revision, reason: row.reason, actor: row.actor, writtenAt: row.written_at.toISOString() }));
  }

  async readRevision(path: string, revision: number): Promise<string | null> {
    if (!this.mountOf(path)) return null;
    const rows = await query<{ content: string }>(
      "SELECT content FROM memory_revisions WHERE org_id = $1 AND path = $2 AND revision = $3",
      [this.orgId, assertMemoryPath(path), revision]
    );
    return rows[0]?.content ?? null;
  }

  /**
   * Validates, then commits one revision. Refusals are answers, not faults:
   * the caller reads `outcome` and fixes the note in the same turn.
   */
  async write(path: string, content: string, options: WriteOptions): Promise<WriteResult> {
    return (await this.prepareWrite(path, content, options))();
  }

  /** Scan without locks; the returned commit still checks revisions and package integrity. */
  async prepareWrite(path: string, content: string, options: WriteOptions): Promise<() => Promise<WriteResult>> {
    options = { ...options };
    let pkg: MemoryPackage;
    let relative: string;
    try {
      ({ pkg, relative } = assertPackagePath(path));
    } catch (error) {
      return async () => ({ outcome: "validation_failed", path, errors: [error instanceof Error ? error.message : String(error)] });
    }
    const mount = this.mountOf(path);
    if (!mount) return async () => ({ outcome: "not_mounted", path, detail: `${packageLabel(pkg)} is not mounted on this turn` });
    if (!mount.writable) return async () => ({ outcome: "not_mounted", path, detail: `${packageLabel(pkg)} is read-only on this turn` });
    if (pkg.kind === "connection" && !SEGMENT_PATTERN.test(pkg.connectionKey)) {
      return async () => ({ outcome: "validation_failed", path, errors: [`a connection key is a lowercase slug such as github or linear, not \`${pkg.connectionKey}\``] });
    }

    const normalized = `${redactSensitiveText(content.replace(/\r\n/g, "\n"), true).replace(/\s+$/, "")}\n`;
    const errors = validateNoteContent(path, normalized);
    if (errors.length) return async () => ({ outcome: "validation_failed", path, errors });
    const verdict = await scanMemoryText(normalized);
    if (!verdict.ok) {
      const quarantined = await quarantine(new MemoryFiles(this.orgId), normalized, verdict.reason, verdict.detail, this.now());
      return async () => ({ outcome: "blocked", path, reason: verdict.reason, quarantinePath: quarantined });
    }

    const prefix = packagePrefix(pkg);
    const now = this.now();
    return () => transaction(async (client) => {
      const currentMount = this.mountOf(path);
      if (!currentMount?.writable) {
        return { outcome: "not_mounted" as const, path, detail: `${packageLabel(pkg)} is not writable on this turn` };
      }
      const current = await client.query<FileRow>(
        "SELECT path, content, revision, updated_at FROM memory_files WHERE org_id = $1 AND path = $2 FOR UPDATE",
        [this.orgId, path]
      );
      const existing = current.rows[0];
      if (existing) {
        if (options.expectedRevision === undefined) {
          return {
            outcome: "conflict" as const,
            path,
            currentRevision: existing.revision,
            currentContent: existing.content,
            detail: `${path} exists at revision ${existing.revision}; read it and send expectedRevision to overwrite`
          };
        }
        if (options.expectedRevision !== existing.revision) {
          return {
            outcome: "conflict" as const,
            path,
            currentRevision: existing.revision,
            currentContent: existing.content,
            detail: `${path} moved to revision ${existing.revision} since revision ${options.expectedRevision} was read; merge and retry`
          };
        }
        if (existing.content === normalized) return { outcome: "unchanged" as const, path, revision: existing.revision };
      }

      // Package rules need the rest of the package: a note must be reachable
      // from the index, and an index may not orphan a note that exists.
      const siblings = await client.query<{ path: string; content: string }>(
        "SELECT path, content FROM memory_files WHERE org_id = $1 AND path LIKE $2",
        [this.orgId, `${escapeLike(prefix)}%`]
      );
      const packageErrors: string[] = [];
      if (relative === INDEX_FILE) {
        const links = indexLinkTargets(normalized);
        for (const row of siblings.rows) {
          const sibling = row.path.slice(prefix.length);
          if (sibling !== INDEX_FILE && !links.has(sibling)) packageErrors.push(`index.md must keep a link to ${sibling}`);
        }
      } else {
        const index = siblings.rows.find((row) => row.path === `${prefix}${INDEX_FILE}`);
        if (!index) packageErrors.push(`write ${prefix}${INDEX_FILE} first and link ${relative} from it`);
        else if (!indexLinkTargets(index.content).has(relative)) {
          packageErrors.push(`not linked from ${prefix}${INDEX_FILE}: add \`[Title](${relative})\` to the index first`);
        }
      }
      if (packageErrors.length) return { outcome: "validation_failed" as const, path, errors: packageErrors };

      const revision = (existing?.revision ?? 0) + 1;
      const inserted = await client.query(
        `INSERT INTO memory_files (org_id, path, content, revision, updated_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, path) DO ${existing ? "UPDATE SET content = excluded.content, revision = excluded.revision, updated_at = excluded.updated_at" : "NOTHING"}
         RETURNING path`,
        [this.orgId, path, normalized, revision, now.toISOString()]
      );
      if (inserted.rows.length === 0) {
        const current = await client.query<FileRow>(
          "SELECT path, content, revision, updated_at FROM memory_files WHERE org_id = $1 AND path = $2 FOR UPDATE",
          [this.orgId, path]
        );
        return { outcome: "conflict" as const, path, currentRevision: current.rows[0]?.revision ?? 0,
          currentContent: current.rows[0]?.content ?? "", detail: `${path} was created concurrently; read it and send expectedRevision to overwrite` };
      }
      await client.query(
        `INSERT INTO memory_revisions (org_id, path, revision, content, reason, actor, written_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [this.orgId, path, revision, normalized, options.reason.slice(0, 500), options.actor.slice(0, 64), now.toISOString()]
      );
      return { outcome: "written" as const, path, revision };
    });
  }

  /** Removes a note. The index has to stop linking it first, and the index itself cannot be removed. */
  async remove(path: string, options: WriteOptions & { expectedRevision: number }): Promise<WriteResult> {
    let pkg: MemoryPackage;
    let relative: string;
    try {
      ({ pkg, relative } = assertPackagePath(path));
    } catch (error) {
      return { outcome: "validation_failed", path, errors: [error instanceof Error ? error.message : String(error)] };
    }
    const mount = this.mountOf(path);
    if (!mount?.writable) return { outcome: "not_mounted", path, detail: `${packageLabel(pkg)} is not writable on this turn` };
    if (relative === INDEX_FILE) return { outcome: "validation_failed", path, errors: ["index.md cannot be removed"] };
    const prefix = packagePrefix(pkg);
    return transaction(async (client) => {
      const current = await client.query<FileRow>(
        "SELECT path, content, revision, updated_at FROM memory_files WHERE org_id = $1 AND path = $2 FOR UPDATE",
        [this.orgId, path]
      );
      const existing = current.rows[0];
      if (!existing) return { outcome: "unchanged" as const, path, revision: 0 };
      if (existing.revision !== options.expectedRevision) {
        return { outcome: "conflict" as const, path, currentRevision: existing.revision, currentContent: existing.content, detail: `${path} is at revision ${existing.revision}` };
      }
      const index = await client.query<{ content: string }>(
        "SELECT content FROM memory_files WHERE org_id = $1 AND path = $2",
        [this.orgId, `${prefix}${INDEX_FILE}`]
      );
      if (index.rows[0] && indexLinkTargets(index.rows[0].content).has(relative)) {
        return { outcome: "validation_failed" as const, path, errors: [`remove the link to ${relative} from ${prefix}${INDEX_FILE} first`] };
      }
      await client.query("DELETE FROM memory_files WHERE org_id = $1 AND path = $2", [this.orgId, path]);
      await client.query(
        `INSERT INTO memory_revisions (org_id, path, revision, content, reason, actor, written_at)
         VALUES ($1, $2, $3, '', $4, $5, $6)`,
        [this.orgId, path, existing.revision + 1, `removed: ${options.reason}`.slice(0, 500), options.actor.slice(0, 64), this.now().toISOString()]
      );
      return { outcome: "written" as const, path, revision: existing.revision + 1 };
    });
  }

  /**
   * Case-insensitive substring over every mounted note, line by line. Notes
   * are small and named, so this is what finds them; ranked full-text over
   * transcripts is appended when the notes alone said little.
   */
  async search(queryText: string, options: { limit?: number; transcripts?: boolean; notes?: boolean; transcriptFilters?: SearchFilters; transcriptOffset?: number; transcriptLimit?: number } = {}): Promise<{ lines: SearchLine[]; transcripts: SearchHit[] }> {
    const needle = queryText.trim();
    const limit = Math.min(options.limit ?? SEARCH_LIMIT, SEARCH_LIMIT);
    if (!needle) return { lines: [], transcripts: [] };
    const prefixes = this.mounted.map((mount) => `${escapeLike(packagePrefix(mount.package))}%`);
    const rows = options.notes === false ? [] : await query<{ path: string; content: string }>(
      `SELECT path, content FROM memory_files
       WHERE org_id = $1 AND path LIKE ANY($2) AND content ILIKE $3 ORDER BY path`,
      [this.orgId, prefixes, `%${escapeLike(needle)}%`]
    );
    const lower = needle.toLowerCase();
    const lines: SearchLine[] = [];
    for (const row of rows) {
      const split = row.content.split("\n");
      for (let i = 0; i < split.length && lines.length < limit; i += 1) {
        const text = split[i] ?? "";
        if (text.toLowerCase().includes(lower)) lines.push({ path: row.path, line: i + 1, text: text.slice(0, 400) });
      }
      if (lines.length >= limit) break;
    }
    const wantTranscripts = options.transcripts ?? lines.length < 10;
    const transcripts = wantTranscripts ? await searchMemory(this.orgId, needle, { ...options.transcriptFilters, kind: "transcript" }, Math.min(options.transcriptLimit ?? Math.min(limit, 10), 50), options.transcriptOffset ?? 0) : [];
    return { lines, transcripts };
  }

  /**
   * What the turn is given inline: each mounted package's index in full, with
   * its revision so a later write can name what it read. Notes are never
   * inlined; the index is the map and `read` is the walk.
   */
  async contextBlock(): Promise<string> {
    const mountsConnections = this.mounted.some((mount) => mount.package.kind === "connections");
    const fixed = this.mounted.filter((mount) => mount.package.kind !== "connections").map((mount) => indexPath(mount.package));
    const rows = await query<{ connection_key: string | null } & Partial<FileRow>>(
      `WITH connection_keys AS (
         SELECT DISTINCT split_part(path, '/', 2) AS connection_key FROM memory_files
          WHERE org_id = $1 AND path LIKE 'connections/%' AND $3::boolean
       )
       SELECT k.connection_key, f.path, f.content, f.revision, f.updated_at
         FROM connection_keys k
         LEFT JOIN memory_files f ON f.org_id = $1 AND f.path = 'connections/' || k.connection_key || '/index.md'
       UNION ALL
       SELECT NULL, path, content, revision, updated_at FROM memory_files WHERE org_id = $1 AND path = ANY($2)
       ORDER BY 1`,
      [this.orgId, fixed, mountsConnections]
    );
    const mounted = this.resolveMountsWith(rows.flatMap((row) => row.connection_key === null ? [] : [row.connection_key]));
    const byPath = new Map(rows.flatMap((row) => typeof row.path === "string" ? [[row.path, row as FileRow] as const] : []));
    const sections: string[] = [];
    for (const mount of mounted) {
      const path = indexPath(mount.package);
      const row = byPath.get(path);
      const access = mount.writable ? "" : ", read-only";
      if (!row) {
        sections.push(`## ${path} (missing${access})`);
        continue;
      }
      const trimmed = row.content.trimEnd();
      const truncated = trimmed.length > INDEX_INJECTION_CHARS;
      const body = truncated ? `${trimmed.slice(0, INDEX_INJECTION_CHARS)}\n[...truncated: read ${path} for the rest]` : trimmed;
      sections.push(`## ${path} (rev ${row.revision}, ${trimmed.length} chars, truncated=${truncated}${access})\n\n${body}`);
    }
    const mounts = mounted.map((mount) => `${packageLabel(mount.package)}${mount.writable ? "" : " (read-only)"}`).join(", ");
    const connections = this.mounted.find((mount) => mount.package.kind === "connections");
    const open = connections?.writable
      ? " Connection packages are created only after runtime-confirmed org activity; memory never proves a service is currently connected or authorized."
      : "";
    return `# memory\n\nPackages mounted this turn: ${mounts}.${open}\n\n${sections.join("\n\n")}\n`;
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Every package that has at least one file in this org, from the durable rows alone. */
export async function listPackages(orgId: string): Promise<MemoryPackage[]> {
  const rows = await query<{ path: string }>(
    "SELECT path FROM memory_files WHERE org_id = $1 AND path NOT LIKE 'transcripts/%' ORDER BY path",
    [orgId]
  );
  const seen = new Map<string, MemoryPackage>();
  for (const row of rows) {
    const pkg = packageOfPath(row.path);
    if (pkg) seen.set(packagePrefix(pkg), pkg);
  }
  return [...seen.values()];
}
