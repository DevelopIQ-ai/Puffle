import * as memory from "@puffle/memory";
import crypto from "node:crypto";

const {
  deleteUserModelCredential, getUserModelCredential, putUserModelCredential, rotateUserModelCredential
} = memory;

export interface CodexSecretRef {
  principalId: string;
  generation: number;
  locator: string;
}

/** The revision is the compare-and-set token a rotation has to present. */
export interface CodexSecretRecord {
  credential: Buffer;
  revision: number;
}

export interface CodexSecretBackend {
  put(ref: CodexSecretRef, value: string): Promise<string>;
  get(ref: CodexSecretRef): Promise<{ credential: string; revision: number } | null>;
  rotate(ref: CodexSecretRef, value: string, expectedRevision: number): Promise<number | null>;
  delete(ref: CodexSecretRef): Promise<void>;
}

export class CodexSecretStoreError extends Error {
  constructor(readonly code: "codex_secret_write_failed" | "codex_secret_read_failed" | "codex_secret_not_found" | "codex_secret_delete_failed" | "codex_secret_rotate_failed" | "codex_secret_rotate_stale") {
    super(code);
    this.name = "CodexSecretStoreError";
  }
}

export class CodexSecretStore {
  constructor(private readonly backend: CodexSecretBackend) {}

  locator(): string {
    return crypto.randomUUID();
  }

  async put(ref: CodexSecretRef, credential: Buffer): Promise<string> {
    try {
      return await this.backend.put(ref, credential.toString("base64"));
    } catch {
      throw new CodexSecretStoreError("codex_secret_write_failed");
    } finally {
      credential.fill(0);
    }
  }

  async get(ref: CodexSecretRef): Promise<CodexSecretRecord> {
    try {
      const value = await this.backend.get(ref);
      if (value === null) throw new CodexSecretStoreError("codex_secret_not_found");
      return { credential: Buffer.from(value.credential, "base64"), revision: value.revision };
    } catch (cause) {
      if (cause instanceof CodexSecretStoreError) throw cause;
      throw new CodexSecretStoreError("codex_secret_read_failed");
    }
  }

  /**
   * Persists a credential the provider rotated under us. It succeeds only while
   * the read it started from is still current and the generation is still the
   * connection's live one, so a stale worker can neither clobber a newer
   * rotation nor resurrect a replaced generation.
   */
  async rotate(ref: CodexSecretRef, credential: Buffer, expectedRevision: number): Promise<number> {
    let revision: number | null;
    try {
      revision = await this.backend.rotate(ref, credential.toString("base64"), expectedRevision);
    } catch {
      throw new CodexSecretStoreError("codex_secret_rotate_failed");
    } finally {
      credential.fill(0);
    }
    if (revision === null) throw new CodexSecretStoreError("codex_secret_rotate_stale");
    return revision;
  }

  async delete(ref: CodexSecretRef): Promise<void> {
    try {
      await this.backend.delete(ref);
    } catch {
      throw new CodexSecretStoreError("codex_secret_delete_failed");
    }
  }
}

export function createControlPlaneModelSecretStore(provider: string): CodexSecretStore {
  return new CodexSecretStore({
    put: (ref, value) => putUserModelCredential({ ...ref, provider, credential: value }),
    get: (ref) => getUserModelCredential({ ...ref, provider }),
    rotate: (ref, value, expectedRevision) => rotateUserModelCredential({
      ...ref, provider, credential: value, expectedRevision
    }),
    delete: async (ref) => { await deleteUserModelCredential({ ...ref, provider }); }
  });
}

export function createControlPlaneCodexSecretStore(): CodexSecretStore {
  return createControlPlaneModelSecretStore("codex");
}

const accountSecretStores = new Map<string, CodexSecretStore>();

/** The store for one connected account, keyed by its account key (`codex`, `codex-1a2b3c4d`, ...). */
export function controlPlaneModelSecretStoreFor(accountKey: string): CodexSecretStore {
  let store = accountSecretStores.get(accountKey);
  if (store === undefined) {
    store = createControlPlaneModelSecretStore(accountKey);
    accountSecretStores.set(accountKey, store);
  }
  return store;
}
