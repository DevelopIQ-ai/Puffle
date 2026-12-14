import { decodeJwt } from "jose";
import type { ChatGptAuthState, ChatGptToken, CodexTokenBroker } from "eve/models/openai";
import {
  CodexSecretStoreError,
  type CodexSecretRecord,
  type CodexSecretRef,
  type CodexSecretStore
} from "./codex-secret-store.ts";

const CODEX_TOKEN_ISSUER = "https://auth.openai.com";
const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
/** How long before expiry a token is treated as spent. */
const TOKEN_FRESHNESS_LEEWAY_MS = 60_000;

export class LocalCodexAuthenticationError extends Error {
  constructor() {
    super("The member's Codex account needs signing in again");
    this.name = "LocalCodexAuthenticationError";
  }
}

export interface PersonalCodexBrokerOptions {
  fetch?: typeof fetch;
  now?: () => number;
  issuer?: string;
  clientId?: string;
}

/** The tokens a Codex `auth.json` credential carries. */
export interface CodexCredentialTokens {
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  accountId?: string;
}

/**
 * Serves eve's Codex transport with a member's own ChatGPT tokens instead of the
 * machine's `codex login`. Eve owns the request protocol and the retry on a
 * rejected token; this only reads, refreshes, and stores the credential.
 */
export function createPersonalCodexTokenBroker(
  ref: CodexSecretRef,
  store: CodexSecretStore,
  options: PersonalCodexBrokerOptions = {}
): CodexTokenBroker {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const issuer = options.issuer ?? CODEX_TOKEN_ISSUER;
  const clientId = options.clientId ?? CODEX_CLIENT_ID;

  let cached: ChatGptToken | undefined;
  let state: ChatGptAuthState = { kind: "checking" };
  let inflight: { forced: boolean; promise: Promise<ChatGptToken> } | undefined;

  const resolveToken = async (forced: boolean, allowReread = true): Promise<ChatGptToken> => {
    const record = await readCredential(store, ref);
    let tokens: CodexCredentialTokens;
    try {
      tokens = parseCodexCredential(record.credential);
    } finally {
      record.credential.fill(0);
    }

    if (!forced && tokens.accessToken !== undefined && isFresh(tokens.accessToken, now())) {
      return accept(tokens);
    }
    if (tokens.refreshToken === undefined) throw authenticationFailure();

    let refreshed: CodexCredentialTokens;
    try {
      refreshed = await refreshCodexTokens({ refreshToken: tokens.refreshToken, fetchImpl, issuer, clientId });
    } catch (cause) {
      // Another worker can consume the old refresh token and commit its
      // replacement before this request receives the issuer's rejection.
      if (allowReread) {
        try {
          const latest = await readCredential(store, ref);
          try {
            const replacement = parseCodexCredential(latest.credential);
            if (latest.revision !== record.revision && replacement.accessToken !== undefined
              && isFresh(replacement.accessToken, now())
              && (!forced || replacement.accessToken !== tokens.accessToken)) return accept(replacement);
          } finally {
            latest.credential.fill(0);
          }
        } catch {
          // No usable committed rotation: preserve the authentication failure.
        }
      }
      state = { kind: "reauth-required" };
      throw cause instanceof LocalCodexAuthenticationError ? cause : authenticationFailure();
    }

    // A refresh can omit account claims. Keep the existing account identity
    // in both this request and the rotated credential, rather than dropping
    // ChatGPT-Account-Id and letting the backend choose a default account.
    const previousAccountId = tokens.accountId ?? accountIdFromToken(tokens.idToken) ?? accountIdFromToken(tokens.accessToken);
    if (refreshed.accountId === undefined && previousAccountId !== undefined) refreshed.accountId = previousAccountId;

    const rotated = buildCodexCredentialBuffer(refreshed, now());
    try {
      await store.rotate(ref, rotated, record.revision);
    } catch (cause) {
      // Another worker refreshed the same credential first, and the token it
      // stored is the live one. Reading it back is cheaper than a second
      // refresh, which would retire the token that worker is already using.
      if (cause instanceof CodexSecretStoreError && cause.code === "codex_secret_rotate_stale" && allowReread) {
        return resolveToken(false, false);
      }
      // The issuer retired the old refresh token when it issued this one, so a
      // rotation we could not store leaves nothing usable behind. Fail here
      // rather than serve a turn from a credential the next turn cannot read.
      cached = undefined;
      state = { kind: "unavailable", reason: "the refreshed Codex credential could not be stored" };
      throw cause;
    }
    return accept(refreshed);
  };

  const accept = (tokens: CodexCredentialTokens): ChatGptToken => {
    if (tokens.accessToken === undefined) throw authenticationFailure();
    const accountId = tokens.accountId ?? accountIdFromToken(tokens.idToken) ?? accountIdFromToken(tokens.accessToken);
    const expiresAt = expirationMs(tokens.accessToken);
    cached = {
      token: tokens.accessToken,
      ...(accountId === undefined ? {} : { accountId }),
      ...(expiresAt === undefined ? {} : { expiresAt })
    };
    state = { kind: "ready" };
    return cached;
  };

  const authenticationFailure = (): LocalCodexAuthenticationError => {
    cached = undefined;
    state = { kind: "reauth-required" };
    return new LocalCodexAuthenticationError();
  };

  const getToken = (reason: "rejected" | "request"): Promise<ChatGptToken> => {
    const forced = reason === "rejected";
    if (!forced && cached !== undefined && isFresh(cached.token, now())) return Promise.resolve(cached);
    // A rejected token has to be replaced even while a plain read is in flight,
    // because that read can hand back the token the backend just refused.
    if (inflight !== undefined && (!forced || inflight.forced)) return inflight.promise;
    const previous = inflight?.promise;
    const promise = (previous === undefined
      ? resolveToken(forced)
      : previous.catch(() => undefined).then(() => resolveToken(forced))
    ).finally(() => {
      if (inflight?.promise === promise) inflight = undefined;
    });
    inflight = { forced, promise };
    return promise;
  };

  return {
    // The credential is neither Codex CLI's nor eve's store; it is the member's
    // own token from our sealed store, so no upstream owner applies.
    credentialOwner: () => undefined,
    getToken: (input) => getToken(input.reason),
    async refreshState() {
      try {
        await getToken("request");
      } catch {
        // The state the failure recorded is the answer.
      }
      return state;
    },
    state() {
      return state;
    }
  };
}

async function readCredential(store: CodexSecretStore, ref: CodexSecretRef): Promise<CodexSecretRecord> {
  try {
    return await store.get(ref);
  } catch {
    throw new LocalCodexAuthenticationError();
  }
}

/** Reads the Codex `auth.json` shape the login ceremony stores. */
export function parseCodexCredential(credential: Buffer): CodexCredentialTokens {
  let parsed: unknown;
  try {
    parsed = JSON.parse(credential.toString("utf8"));
  } catch {
    throw new LocalCodexAuthenticationError();
  }
  const file = record(parsed);
  const tokens = record(file?.tokens);
  if (tokens === null) throw new LocalCodexAuthenticationError();
  return {
    ...text(tokens.access_token) === undefined ? {} : { accessToken: text(tokens.access_token) },
    ...text(tokens.refresh_token) === undefined ? {} : { refreshToken: text(tokens.refresh_token) },
    ...text(tokens.id_token) === undefined ? {} : { idToken: text(tokens.id_token) },
    ...text(tokens.account_id) === undefined ? {} : { accountId: text(tokens.account_id) }
  };
}

export function buildCodexCredentialBuffer(tokens: CodexCredentialTokens, nowMs: number): Buffer {
  return Buffer.from(JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      ...tokens.accessToken === undefined ? {} : { access_token: tokens.accessToken },
      ...tokens.refreshToken === undefined ? {} : { refresh_token: tokens.refreshToken },
      ...tokens.idToken === undefined ? {} : { id_token: tokens.idToken },
      ...tokens.accountId === undefined ? {} : { account_id: tokens.accountId }
    },
    last_refresh: new Date(nowMs).toISOString()
  }, null, 2));
}

async function refreshCodexTokens(input: {
  refreshToken: string;
  fetchImpl: typeof fetch;
  issuer: string;
  clientId: string;
}): Promise<CodexCredentialTokens> {
  const response = await input.fetchImpl(`${input.issuer}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: input.clientId,
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
      scope: "openid profile email"
    })
  });
  if (!response.ok) throw new LocalCodexAuthenticationError();
  const body = record(await response.json().catch(() => null));
  const accessToken = text(body?.access_token);
  const refreshToken = text(body?.refresh_token) ?? input.refreshToken;
  if (accessToken === undefined) throw new LocalCodexAuthenticationError();
  const idToken = text(body?.id_token);
  const accountId = accountIdFromToken(idToken) ?? accountIdFromToken(accessToken);
  return {
    accessToken,
    refreshToken,
    ...idToken === undefined ? {} : { idToken },
    ...accountId === undefined ? {} : { accountId }
  };
}

function isFresh(token: string, nowMs: number): boolean {
  const expiresAt = expirationMs(token);
  return expiresAt === undefined || expiresAt - TOKEN_FRESHNESS_LEEWAY_MS > nowMs;
}

function expirationMs(token: string): number | undefined {
  const claims = decodeClaims(token);
  return typeof claims?.exp === "number" ? claims.exp * 1000 : undefined;
}

function accountIdFromToken(token: string | undefined): string | undefined {
  const claims = decodeClaims(token);
  if (claims === undefined) return undefined;
  const auth = record(claims["https://api.openai.com/auth"]);
  const organizations = claims.organizations;
  return text(claims.chatgpt_account_id)
    ?? text(auth?.chatgpt_account_id)
    ?? (Array.isArray(organizations) ? text(record(organizations[0])?.id) : undefined);
}

function decodeClaims(token: string | undefined): Record<string, unknown> | undefined {
  if (token === undefined) return undefined;
  try {
    return decodeJwt(token) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}
