export interface PdfInputScope {
  readonly orgId: string;
  readonly environment: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly principalId: string;
  readonly sourceSessionIds: readonly string[];
}

interface Entry {
  readonly scope: PdfInputScope;
  readonly version: string;
  readonly bytes: number;
  readonly value: Promise<string | null>;
  readonly expiry: ReturnType<typeof setTimeout>;
}

/** Verified immutable input only. Callers must authorize and read the current ledger before every hit. */
export class PdfTurnInputs {
  private readonly entries = new Map<string, Entry>();
  private reservedBytes = 0;

  constructor(private readonly maxBytes = 80 * 1024 * 1024, private readonly retentionMs = 10 * 60 * 1000) {}

  get retainedBytes(): number { return this.reservedBytes; }

  async load(scope: PdfInputScope, file: { id: string; bytes: number; chunks: number }, version: string,
    read: () => Promise<Uint8Array | null>): Promise<string | null> {
    const key = JSON.stringify([scope.orgId, scope.environment, scope.sessionId, scope.turnId,
      scope.principalId, scope.sourceSessionIds, file.id, file.bytes, file.chunks]);
    const existing = this.entries.get(key);
    if (existing?.version === version) {
      this.entries.delete(key); this.entries.set(key, existing);
      console.info("chat PDF input reuse", { orgId: scope.orgId, sessionId: scope.sessionId, turnId: scope.turnId,
        outcome: "hit", bytes: file.bytes, retainedBytes: this.reservedBytes });
      return existing.value;
    }
    if (existing !== undefined) this.remove(key, existing);
    // Two bytes per UTF-16 code unit conservatively bounds retained base64,
    // including pending loads. Raw PDF buffers are never retained by this cache.
    const bytes = 2 * 4 * Math.ceil(file.bytes / 3);
    const encode = async () => {
      const original = await read();
      return original === null ? null : Buffer.from(original).toString("base64");
    };
    if (bytes > this.maxBytes) return encode();
    while (this.reservedBytes + bytes > this.maxBytes || this.entries.size >= 128) {
      const oldest = this.entries.entries().next().value;
      if (oldest === undefined) break;
      this.remove(...oldest);
    }
    const value = Promise.resolve().then(encode);
    const entry: Entry = { scope, version, bytes, value,
      expiry: setTimeout(() => this.remove(key, entry), this.retentionMs) };
    entry.expiry.unref();
    this.reservedBytes += bytes;
    this.entries.set(key, entry);
    console.info("chat PDF input reuse", { orgId: scope.orgId, sessionId: scope.sessionId, turnId: scope.turnId,
      outcome: "miss", bytes: file.bytes, retainedBytes: this.reservedBytes });
    try {
      const encoded = await value;
      if (encoded === null) this.remove(key, entry);
      return encoded;
    } catch (cause) {
      this.remove(key, entry);
      throw cause;
    }
  }

  forget(orgId: string, sessionId: string, turnId?: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.scope.orgId === orgId && entry.scope.sessionId === sessionId
        && (turnId === undefined || entry.scope.turnId === turnId)) this.remove(key, entry);
    }
  }

  private remove(key: string, entry: Entry): void {
    if (this.entries.get(key) !== entry) return;
    clearTimeout(entry.expiry);
    this.entries.delete(key);
    this.reservedBytes -= entry.bytes;
  }
}

export const pdfTurnInputs = new PdfTurnInputs();
