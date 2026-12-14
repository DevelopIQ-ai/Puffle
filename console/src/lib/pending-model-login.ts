import type { ModelAccountLogin } from "./console-api";

export const PENDING_MODEL_LOGIN_STORAGE_KEY = "puffle-pending-model-login";

export type PendingModelLogin = Omit<ModelAccountLogin, "deviceCode"> & { expiresAt: number };

export class ModelAccountLoadSequence {
  private current = 0;

  begin(): number {
    this.current += 1;
    return this.current;
  }

  invalidate(): void {
    this.current += 1;
  }

  isCurrent(request: number): boolean {
    return request === this.current;
  }
}

interface BrowserStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface BrowserStorageHost {
  readonly sessionStorage: BrowserStorage;
}

export function getSessionStorage(host: BrowserStorageHost): BrowserStorage | null {
  try {
    return host.sessionStorage;
  } catch {
    return null;
  }
}

export function savePendingModelLogin(
  storage: BrowserStorage | null,
  login: ModelAccountLogin,
  now = Date.now()
): PendingModelLogin | null {
  const { loginId, userCode, verificationUri, expiresIn, interval } = login;
  if (!userCode || !verificationUri) return null;
  const pending = { loginId, userCode, verificationUri, expiresIn, interval, expiresAt: now + expiresIn * 1000 };
  try {
    storage?.setItem(
      PENDING_MODEL_LOGIN_STORAGE_KEY,
      JSON.stringify(pending)
    );
  } catch {
    // Storage is a reload convenience. A browser policy must not break login.
  }
  return pending;
}

export function resolvePendingModelLogin(
  storage: BrowserStorage | null,
  current: PendingModelLogin | null,
  expectedLoginId: string | null,
  now = Date.now()
): PendingModelLogin | null {
  if (current?.loginId === expectedLoginId && current.expiresAt > now && current.userCode && current.verificationUri) {
    return current;
  }
  return readPendingModelLogin(storage, expectedLoginId, now);
}

export function readPendingModelLogin(
  storage: BrowserStorage | null,
  expectedLoginId: string | null,
  now = Date.now()
): PendingModelLogin | null {
  if (expectedLoginId === null) {
    clearPendingModelLogin(storage);
    return null;
  }
  if (storage === null) return null;
  try {
    const value = JSON.parse(storage.getItem(PENDING_MODEL_LOGIN_STORAGE_KEY) ?? "null") as {
      loginId?: unknown;
      userCode?: unknown;
      verificationUri?: unknown;
      interval?: unknown;
      expiresAt?: unknown;
    } | null;
    if (
      value === null ||
      value.loginId !== expectedLoginId ||
      typeof value.userCode !== "string" ||
      value.userCode.length === 0 ||
      typeof value.verificationUri !== "string" ||
      value.verificationUri.length === 0 ||
      typeof value.interval !== "number" ||
      typeof value.expiresAt !== "number" ||
      value.expiresAt <= now
    ) {
      clearPendingModelLogin(storage);
      return null;
    }
    return {
      loginId: expectedLoginId,
      userCode: value.userCode,
      verificationUri: value.verificationUri,
      expiresIn: Math.ceil((value.expiresAt - now) / 1000),
      interval: value.interval,
      expiresAt: value.expiresAt
    };
  } catch {
    clearPendingModelLogin(storage);
    return null;
  }
}

export function clearPendingModelLogin(storage: BrowserStorage | null): void {
  try {
    storage?.removeItem(PENDING_MODEL_LOGIN_STORAGE_KEY);
  } catch {
    // Some browsers deny storage access. Clearing remains best-effort.
  }
}
