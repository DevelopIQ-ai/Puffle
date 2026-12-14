import { MemoryFiles } from "./files";
import { indexMemory, type IndexResult } from "./index/indexer";
import { searchMemory, type SearchFilters, type SearchHit } from "./index/search";
import { MemoryPackages, type MountedPackage } from "./packages";
import { appendTranscriptTurn, type TranscriptTurn } from "./transcripts";

/**
 * One org's memory: the packages the agent reads and writes, the transcript
 * projection beside them, and the derived full-text index. Every call is
 * scoped to that org in postgres, so two orgs can never read each other.
 */
export class MemoryStore {
  readonly orgId: string;
  readonly files: MemoryFiles;
  private readonly now: () => Date;

  constructor(orgId: string, options: { now?: () => Date } = {}) {
    this.orgId = orgId;
    this.files = new MemoryFiles(orgId);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Creates the org package's index if it is absent. Idempotent and cheap, so
   * callers run it on every authenticated request rather than depending on a
   * signup webhook arriving first.
   */
  async provision(): Promise<void> {
    await this.packages([{ package: { kind: "org" }, writable: true }]).provision();
  }

  /** A view over the packages one turn may see. */
  packages(mounted: readonly MountedPackage[]): MemoryPackages {
    return new MemoryPackages(this.orgId, mounted, { now: this.now });
  }

  index(): Promise<IndexResult> {
    return indexMemory(this.files, this.now());
  }

  search(query: string, filters?: SearchFilters, limit?: number): Promise<SearchHit[]> {
    return searchMemory(this.orgId, query, filters, limit);
  }

  /**
   * Projects one turn into the session's transcript document so search can
   * reach it later. Returns null when the turn had nothing worth recording.
   */
  async recordTurn(sessionId: string, turn: TranscriptTurn): Promise<string | null> {
    const path = await appendTranscriptTurn(this.files, sessionId, turn, { now: this.now() });
    // Refresh only this transcript, including on replay after an index failure.
    if (path !== null) await indexMemory(this.files, this.now(), [path]);
    return path;
  }
}
