import { CodexSecretStoreError } from "./codex-secret-store.ts";
import { parseCodexCredential } from "./codex-token-broker.ts";

const CHATGPT_AUTH_BASE_URL = "https://auth.openai.com";
const CHATGPT_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export interface ClaimedCodexRevocation {
  revocationId: string;
  principalId: string;
  generation: number;
  secretLocator: string;
  leaseToken: string;
}

export interface CodexRevocationRepository {
  heartbeat(revocationId: string, leaseToken: string, leaseMs: number): Promise<boolean>;
  finish(input: {
    revocationId: string;
    leaseToken: string;
    generation: number;
    success: boolean;
    lastErrorCode?: string | null;
  }): Promise<boolean>;
}

export interface CodexRevocationSecretStore {
  get(ref: { principalId: string; generation: number; locator: string }): Promise<{ credential: Buffer }>;
  delete(ref: { principalId: string; generation: number; locator: string }): Promise<void>;
}

export interface CodexRevocationOptions {
  fetch?: typeof fetch;
}

export async function runCodexRevocation(
  revocation: ClaimedCodexRevocation,
  repository: CodexRevocationRepository,
  secrets: CodexRevocationSecretStore,
  options: CodexRevocationOptions = {},
  leaseMs = 30_000,
  heartbeatMs = Math.floor(leaseMs / 3)
): Promise<"completed" | "failed" | "lease_lost"> {
  let leaseLost = false;
  let timer: NodeJS.Timeout | undefined;
  const scheduleHeartbeat = () => {
    timer = setTimeout(async () => {
      try {
        leaseLost = !await repository.heartbeat(revocation.revocationId, revocation.leaseToken, leaseMs);
      } catch {
        leaseLost = true;
      } finally {
        if (!leaseLost) scheduleHeartbeat();
      }
    }, heartbeatMs);
  };
  scheduleHeartbeat();
  try {
    const ref = { principalId: revocation.principalId, generation: revocation.generation, locator: revocation.secretLocator };
    const stored = await secrets.get(ref);
    try {
      await revokeChatGptRefreshToken(stored.credential, options.fetch ?? globalThis.fetch);
    } finally {
      stored.credential.fill(0);
    }
    await secrets.delete(ref);
    if (leaseLost) return "lease_lost";
    return await repository.finish({ ...revocation, success: true, lastErrorCode: null })
      ? "completed" : "lease_lost";
  } catch (cause) {
    if (leaseLost) return "lease_lost";
    if (cause instanceof CodexSecretStoreError && cause.code === "codex_secret_not_found") {
      return await repository.finish({ ...revocation, success: true, lastErrorCode: null })
        ? "completed" : "lease_lost";
    }
    const lastErrorCode = cause instanceof CodexTokenRevokeError ? "codex_token_revoke_failed" : "codex_secret_delete_failed";
    return await repository.finish({ ...revocation, success: false, lastErrorCode })
      ? "failed" : "lease_lost";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export class CodexTokenRevokeError extends Error {
  constructor() { super("codex_token_revoke_failed"); }
}

/**
 * Retires the member's refresh token at the issuer, so disconnecting ends the
 * authorization rather than only forgetting our copy of it. A credential we
 * cannot read has no token left to retire, and deleting it is the whole job.
 */
async function revokeChatGptRefreshToken(credential: Buffer, fetchImpl: typeof fetch): Promise<void> {
  let refreshToken: string | undefined;
  try {
    refreshToken = parseCodexCredential(credential).refreshToken;
  } catch {
    return;
  }
  if (refreshToken === undefined) return;
  let response: Response;
  try {
    response = await fetchImpl(`${CHATGPT_AUTH_BASE_URL}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CHATGPT_CODEX_CLIENT_ID,
        token: refreshToken,
        token_type_hint: "refresh_token"
      }).toString(),
      // An unanswered revoke would otherwise hold its socket until the runtime
      // limit; a timed-out revoke is retried through the claim lease.
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new CodexTokenRevokeError();
  }
  // A token the issuer has already retired answers 400, and that is the state
  // this is trying to reach.
  if (!response.ok && response.status !== 400) throw new CodexTokenRevokeError();
}
