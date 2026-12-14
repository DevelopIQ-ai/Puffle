export interface ClaimedCodexLogin {
  attemptId: string; principalId: string; generation: number; expiresAt: Date; leaseToken: string;
}

export interface CodexLoginRepository {
  stage(input: { attemptId: string; leaseToken: string; generation: number; secretLocator: string }): Promise<string | null>;
  heartbeat(attemptId: string, leaseToken: string, leaseMs: number): Promise<boolean>;
  publish(input: { attemptId: string; leaseToken: string; generation: number; challengeUrl: string; userCode: string }): Promise<boolean>;
  complete(input: { attemptId: string; leaseToken: string; generation: number; secretLocator: string; planType?: string | null; accountLabel?: string | null }): Promise<unknown | null>;
  finish(input: { attemptId: string; leaseToken: string; generation: number; status: "failed" | "cancelled" | "timed_out"; lastErrorCode: string }): Promise<boolean>;
}

export interface CodexLoginSecretStore {
  locator(): string;
  put(ref: { principalId: string; generation: number; locator: string }, credential: Buffer): Promise<string>;
  delete(ref: { principalId: string; generation: number; locator: string }): Promise<void>;
}

/**
 * A provider message can carry an opaque token, so anything long enough to be
 * one is dropped before the reason is recorded or logged.
 */
export function codexLoginFailureDetail(cause: unknown): string {
  const message = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  return message.replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]").slice(0, 200);
}

export class CodexLoginBackpressureError extends Error {
  readonly retryable = true;
  constructor() { super("codex_login_capacity_reached"); }
}

export class CodexLoginCapacity {
  private active = 0;
  private readonly principals = new Set<string>();
  constructor(readonly maximum: number) { if (!Number.isInteger(maximum) || maximum < 1) throw new Error("invalid_codex_login_capacity"); }
  async run<T>(principalId: string, work: () => Promise<T>): Promise<T> {
    if (this.active >= this.maximum || this.principals.has(principalId)) throw new CodexLoginBackpressureError();
    this.active += 1; this.principals.add(principalId);
    try { return await work(); } finally { this.active -= 1; this.principals.delete(principalId); }
  }
  get available(): boolean { return this.active < this.maximum; }
  holds(principalId: string): boolean { return this.principals.has(principalId); }
}
