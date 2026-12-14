/** Browser-only recovery metadata. Credentials and form fields never belong here. */
export const AUTHORIZATION_RESULT_PREFIX = "puffle:authorization-result:";
export const AUTHORIZATION_TTL_MS = 30 * 60 * 1_000;

export interface AuthorizationAttempt {
  state: string;
  url: string;
  account: { owner: string; name: string; member: string | null; label: null; invocationEnabled: boolean };
  expiresAt: number;
}

export interface AuthorizationResult {
  state: string;
  channel: string;
  outcome: "connected" | "failed";
  integration?: string;
  expiresAt: number;
}

export function authorizationAttemptKey(chatPath: string, callId: string, integration: string, accountId: string): string {
  return `puffle:authorization-attempt:${JSON.stringify([chatPath, callId, integration, accountId])}`;
}

export function saveAuthorizationAttempt(key: string | null, attempt: AuthorizationAttempt | null): void {
  if (!key) return;
  try {
    if (attempt) window.sessionStorage.setItem(key, JSON.stringify(attempt));
    else window.sessionStorage.removeItem(key);
  } catch { /* Storage may be unavailable; the live callback still works. */ }
}

export function readAuthorizationAttempt(key: string | null): AuthorizationAttempt | null {
  if (!key) return null;
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    const url = new URL(value?.url);
    if (typeof value.state === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(value.state)
      && url.protocol === "https:" && !url.username && !url.password
      && typeof value.expiresAt === "number" && value.expiresAt > Date.now()
      && value.expiresAt <= Date.now() + AUTHORIZATION_TTL_MS
      && ["org", "user"].includes(value.account?.owner)
      && typeof value.account.name === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(value.account.name)
      && (value.account.member === null || typeof value.account.member === "string")) {
      // An attempt saved without the flag cannot prove the account was working.
      return { ...value, account: { ...value.account, label: null, invocationEnabled: value.account.invocationEnabled === true } };
    }
  } catch { /* Invalid or expired browser state is not an authorization result. */ }
  saveAuthorizationAttempt(key, null);
  return null;
}

export function readAuthorizationResult(state: string): AuthorizationResult | null {
  try {
    const key = `${AUTHORIZATION_RESULT_PREFIX}${state}`;
    const result = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (result?.state === state && typeof result.expiresAt === "number" && result.expiresAt > Date.now()
      && ["connected", "failed"].includes(result.outcome)) return result;
    window.localStorage.removeItem(key);
  } catch { /* BroadcastChannel remains available without persistent storage. */ }
  return null;
}

/** A connect this card started: the accounts that existed before it and when
 * it began. It lets the card recognize its own new account after a reload.
 * Account ids only, never credentials. */
export interface ConnectAttempt {
  baseline: string[];
  startedAt: number;
  /** Completed identity is a lookup hint, always checked against live inventory. */
  accountId?: string;
}

export function connectAttemptKey(chatPath: string, callId: string, integration: string): string {
  return `puffle:connect-attempt:${JSON.stringify([chatPath, callId, integration])}`;
}

export function saveConnectAttempt(key: string | null, attempt: ConnectAttempt | null): void {
  if (!key) return;
  try {
    if (attempt) window.sessionStorage.setItem(key, JSON.stringify(attempt));
    else window.sessionStorage.removeItem(key);
  } catch { /* Storage may be unavailable; the live card still works. */ }
}

export function readConnectAttempt(key: string | null): ConnectAttempt | null {
  if (!key) return null;
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    if (!value || !Array.isArray(value.baseline) || value.baseline.length > 500
      || !value.baseline.every((id: unknown) => typeof id === "string" && id.length > 0 && id.length <= 512)
      || typeof value.startedAt !== "number" || value.startedAt > Date.now()
      || (value.accountId === undefined ? Date.now() - value.startedAt > AUTHORIZATION_TTL_MS
        : typeof value.accountId !== "string" || !/^(?:org|user)\.[A-Za-z0-9_.:-]{1,256}$/.test(value.accountId))) {
      saveConnectAttempt(key, null);
      return null;
    }
    return { baseline: value.baseline, startedAt: value.startedAt, ...(value.accountId === undefined ? {} : { accountId: value.accountId }) };
  } catch {
    return null;
  }
}
