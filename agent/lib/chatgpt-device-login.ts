import { decodeJwt } from "jose";
import { buildCodexCredentialBuffer } from "./codex-token-broker.ts";
import {
  codexLoginFailureDetail,
  type ClaimedCodexLogin,
  type CodexLoginRepository,
  type CodexLoginSecretStore
} from "./codex-device-login.ts";

const CHATGPT_AUTH_BASE_URL = "https://auth.openai.com";
const CHATGPT_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CHATGPT_CODEX_DEVICE_CALLBACK_URL = `${CHATGPT_AUTH_BASE_URL}/deviceauth/callback`;
const CHATGPT_CODEX_DEVICE_CODE_TIMEOUT_MS = 15 * 60_000;
const CHATGPT_CODEX_DEVICE_REQUEST_TIMEOUT_MS = 30_000;
const CHATGPT_CODEX_DEVICE_CODE_DEFAULT_INTERVAL_MS = 5_000;
const CHATGPT_CODEX_DEVICE_CODE_MIN_INTERVAL_MS = 1_000;

export interface ChatGptDeviceLoginOptions {
  fetch?: typeof fetch;
  leaseMs?: number;
  heartbeatMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

type ChatGptDeviceLoginPhase =
  | "challenge" | "authorization" | "token" | "credential" | "activation";

interface DeviceCodeResponse {
  deviceAuthId: string;
  userCode: string;
  verificationUrl: string;
  intervalMs: number;
}

interface AuthorizationCodeResponse {
  authorizationCode: string;
  codeVerifier: string;
}

interface TokenExchangeResponse {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  accountId?: string;
  email?: string;
  expiresAtMs: number;
}

export async function runChatGptDeviceLogin(
  attempt: ClaimedCodexLogin,
  repository: CodexLoginRepository,
  secrets: CodexLoginSecretStore,
  options: ChatGptDeviceLoginOptions = {},
  externalSignal?: AbortSignal
): Promise<"completed" | "failed" | "cancelled" | "timed_out" | "lease_lost"> {
  const abort = new AbortController();
  const forwardAbort = () => abort.abort(externalSignal?.reason ?? new Error("chatgpt_login_cancelled"));
  externalSignal?.addEventListener("abort", forwardAbort, { once: true });

  const fetchFn = options.fetch ?? fetch;
  const leaseMs = options.leaseMs ?? 30_000;
  const heartbeatMs = options.heartbeatMs ?? Math.floor(leaseMs / 3);
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(line));

  let timer: NodeJS.Timeout | undefined;
  let terminal: "cancelled" | "timed_out" | "lease_lost" | null = null;
  let phase: ChatGptDeviceLoginPhase = "challenge";

  try {
    const remainingMs = Math.max(0, attempt.expiresAt.getTime() - now());
    const timeout = setTimeout(() => {
      terminal = "timed_out";
      abort.abort(new Error("chatgpt_login_timed_out"));
    }, remainingMs);

    const scheduleHeartbeat = () => {
      timer = setTimeout(async () => {
        try {
          const owned = await repository.heartbeat(attempt.attemptId, attempt.leaseToken, leaseMs);
          if (!owned) {
            terminal = "lease_lost";
            abort.abort(new Error("chatgpt_login_lease_lost"));
          }
        } catch {
          terminal = "lease_lost";
          abort.abort(new Error("chatgpt_login_lease_lost"));
        } finally {
          if (!abort.signal.aborted) scheduleHeartbeat();
        }
      }, heartbeatMs);
    };
    scheduleHeartbeat();

    try {
      const deviceCode = await requestChatGptDeviceCode(fetchFn, abort.signal);
      phase = "authorization";
      if (!await repository.publish({
        attemptId: attempt.attemptId,
        leaseToken: attempt.leaseToken,
        generation: attempt.generation,
        challengeUrl: deviceCode.verificationUrl,
        userCode: deviceCode.userCode
      })) {
        terminal = "lease_lost";
        abort.abort(new Error("chatgpt_login_lease_lost"));
        return "lease_lost";
      }

      const authorization = await pollChatGptDeviceCode({
        fetchFn,
        deviceAuthId: deviceCode.deviceAuthId,
        userCode: deviceCode.userCode,
        intervalMs: deviceCode.intervalMs,
        signal: abort.signal
      });

      phase = "token";
      const tokens = await exchangeChatGptDeviceCode({
        fetchFn,
        authorizationCode: authorization.authorizationCode,
        codeVerifier: authorization.codeVerifier,
        signal: abort.signal
      });

      phase = "credential";
      const locator = await repository.stage({
        attemptId: attempt.attemptId,
        leaseToken: attempt.leaseToken,
        generation: attempt.generation,
        secretLocator: secrets.locator()
      });
      if (!locator) {
        return "lease_lost";
      }

      phase = "activation";
      const credential = buildChatGptCredentialBuffer(tokens);
      const ref = { principalId: attempt.principalId, generation: attempt.generation, locator };
      await secrets.put(ref, credential);

      const completed = await repository.complete({
        attemptId: attempt.attemptId,
        leaseToken: attempt.leaseToken,
        generation: attempt.generation,
        secretLocator: locator,
        planType: null,
        accountLabel: tokens.email ?? null
      });
      if (!completed) return "lease_lost";
      return "completed";
    } finally {
      clearTimeout(timeout);
    }
  } catch (cause) {
    const status = loginTerminalStatus(terminal, externalSignal?.aborted === true);
    const lastErrorCode = status === "failed" ? `chatgpt_login_${phase}_failed` : `chatgpt_login_${status}`;
    log(`chatgpt-login: attempt=${attempt.attemptId} phase=${phase} outcome=${status} detail=${codexLoginFailureDetail(cause)}`);
    if (status !== "lease_lost") {
      await repository.finish({
        attemptId: attempt.attemptId,
        leaseToken: attempt.leaseToken,
        generation: attempt.generation,
        status,
        lastErrorCode
      }).catch(() => false);
    }
    return status;
  } finally {
    if (timer) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", forwardAbort);
  }
}

export function buildChatGptCredentialBuffer(tokens: TokenExchangeResponse): Buffer {
  return buildCodexCredentialBuffer({
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    ...tokens.idToken === undefined ? {} : { idToken: tokens.idToken },
    ...tokens.accountId === undefined ? {} : { accountId: tokens.accountId }
  }, Date.now());
}

async function requestChatGptDeviceCode(
  fetchFn: typeof fetch,
  signal?: AbortSignal
): Promise<DeviceCodeResponse> {
  signal?.throwIfAborted();
  const response = await fetchFn(`${CHATGPT_AUTH_BASE_URL}/api/accounts/deviceauth/usercode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CHATGPT_CODEX_CLIENT_ID }),
    signal
  });

  const bodyText = await readResponseText(response, response.ok ? 256 * 1024 : 8 * 1024);
  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("chatgpt_device_code_not_enabled");
    }
    throw new Error(formatHttpError("chatgpt device code request failed", response.status, bodyText));
  }

  const body = parseJsonObject(bodyText);
  const deviceAuthId = readNonEmptyString(body?.device_auth_id);
  const userCode = readNonEmptyString(body?.user_code) ?? readNonEmptyString(body?.usercode);
  if (!deviceAuthId || !userCode) {
    throw new Error("chatgpt_device_code_response_invalid");
  }

  const intervalMs = positiveSecondsToMilliseconds(body?.interval) ?? CHATGPT_CODEX_DEVICE_CODE_DEFAULT_INTERVAL_MS;
  return {
    deviceAuthId,
    userCode,
    verificationUrl: `${CHATGPT_AUTH_BASE_URL}/codex/device`,
    intervalMs
  };
}

async function pollChatGptDeviceCode(params: {
  fetchFn: typeof fetch;
  deviceAuthId: string;
  userCode: string;
  intervalMs: number;
  signal?: AbortSignal;
}): Promise<AuthorizationCodeResponse> {
  const deadlineMs = Date.now() + CHATGPT_CODEX_DEVICE_CODE_TIMEOUT_MS;

  while (Date.now() < deadlineMs) {
    params.signal?.throwIfAborted();
    const requestTimeoutMs = Math.min(CHATGPT_CODEX_DEVICE_REQUEST_TIMEOUT_MS, Math.max(0, deadlineMs - Date.now()));
    if (requestTimeoutMs <= 0) break;

    let response: Response;
    try {
      response = await params.fetchFn(`${CHATGPT_AUTH_BASE_URL}/api/accounts/deviceauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device_auth_id: params.deviceAuthId,
          user_code: params.userCode
        }),
        signal: params.signal
      });
    } catch (error) {
      if (params.signal?.aborted) throw error;
      await waitForDeviceCodePoll(resolveNextPollDelayMs(params.intervalMs, deadlineMs), params.signal);
      continue;
    }

    const bodyText = await readResponseText(response, response.ok ? 256 * 1024 : 8 * 1024);

    if (response.ok) {
      const body = parseJsonObject(bodyText);
      const authorizationCode = readNonEmptyString(body?.authorization_code);
      const codeVerifier = readNonEmptyString(body?.code_verifier);
      if (!authorizationCode || !codeVerifier) {
        throw new Error("chatgpt_device_authorization_code_invalid");
      }
      return { authorizationCode, codeVerifier };
    }

    if (response.status === 403 || response.status === 404) {
      await waitForDeviceCodePoll(resolveNextPollDelayMs(params.intervalMs, deadlineMs), params.signal);
      continue;
    }

    throw new Error(formatHttpError("chatgpt device authorization failed", response.status, bodyText));
  }

  throw new Error("chatgpt_device_authorization_timed_out");
}

async function exchangeChatGptDeviceCode(params: {
  fetchFn: typeof fetch;
  authorizationCode: string;
  codeVerifier: string;
  signal?: AbortSignal;
}): Promise<TokenExchangeResponse> {
  params.signal?.throwIfAborted();
  const response = await params.fetchFn(`${CHATGPT_AUTH_BASE_URL}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: params.authorizationCode,
      redirect_uri: CHATGPT_CODEX_DEVICE_CALLBACK_URL,
      client_id: CHATGPT_CODEX_CLIENT_ID,
      code_verifier: params.codeVerifier
    }).toString(),
    signal: params.signal
  });

  const bodyText = await readResponseText(response, response.ok ? 256 * 1024 : 8 * 1024);
  if (!response.ok) {
    throw new Error(formatHttpError("chatgpt device token exchange failed", response.status, bodyText));
  }

  const body = parseJsonObject(bodyText);
  const accessToken = readNonEmptyString(body?.access_token);
  const refreshToken = readNonEmptyString(body?.refresh_token);
  if (!accessToken || !refreshToken) {
    throw new Error("chatgpt_token_exchange_missing_tokens");
  }

  const idToken = readNonEmptyString(body?.id_token);
  const accountId =
    extractChatGptAccountIdFromToken(idToken) ??
    extractChatGptAccountIdFromToken(accessToken);
  const email =
    extractChatGptEmailFromToken(idToken) ??
    extractChatGptEmailFromToken(accessToken);
  const expiresAtMs = resolveExpiresAtMs(body?.expires_in) ?? readJwtExpirationMs(accessToken) ?? Date.now();

  return {
    accessToken,
    refreshToken,
    ...(idToken !== undefined && { idToken }),
    ...(accountId !== undefined && { accountId }),
    ...(email !== undefined && { email }),
    expiresAtMs
  };
}

function loginTerminalStatus(
  terminal: "cancelled" | "timed_out" | "lease_lost" | null,
  externallyAborted: boolean
): "cancelled" | "timed_out" | "lease_lost" | "failed" {
  return terminal ?? (externallyAborted ? "cancelled" : "failed");
}

function resolveNextPollDelayMs(intervalMs: number, deadlineMs: number): number {
  const remainingMs = Math.max(0, deadlineMs - Date.now());
  return Math.min(Math.max(intervalMs, CHATGPT_CODEX_DEVICE_CODE_MIN_INTERVAL_MS), remainingMs);
}

function waitForDeviceCodePoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("chatgpt_login_cancelled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function readResponseText(response: Response, limitBytes: number): Promise<string> {
  const buffer = await response.arrayBuffer();
  const length = Math.min(buffer.byteLength, limitBytes);
  return new TextDecoder().decode(buffer.slice(0, length));
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function positiveSecondsToMilliseconds(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.ceil(value * 1000);
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.ceil(parsed * 1000);
  }
  return undefined;
}

function resolveExpiresAtMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Date.now() + Math.ceil(value * 1000);
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Date.now() + Math.ceil(parsed * 1000);
  }
  return undefined;
}

function readJwtExpirationMs(token: string | undefined): number | undefined {
  const claims = decodeChatGptJwt(token);
  if (claims?.exp === undefined || typeof claims.exp !== "number") return undefined;
  return claims.exp * 1000;
}

function extractChatGptAccountIdFromToken(token: string | undefined): string | undefined {
  const claims = decodeChatGptJwt(token);
  if (claims === undefined) return undefined;

  const auth = claims["https://api.openai.com/auth"];
  const organizations = claims.organizations;

  return (
    readNonEmptyString(claims.chatgpt_account_id) ??
    (isRecord(auth) ? readNonEmptyString(auth.chatgpt_account_id) : undefined) ??
    (Array.isArray(organizations) && organizations.length > 0 && isRecord(organizations[0])
      ? readNonEmptyString(organizations[0].id)
      : undefined)
  );
}

function extractChatGptEmailFromToken(token: string | undefined): string | undefined {
  const claims = decodeChatGptJwt(token);
  if (claims === undefined) return undefined;
  return readNonEmptyString(claims.email);
}

function decodeChatGptJwt(token: string | undefined): Record<string, unknown> | undefined {
  if (token === undefined) return undefined;
  try {
    return decodeJwt(token) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatHttpError(prefix: string, status: number, bodyText: string): string {
  const body = parseJsonObject(bodyText);
  const error = readNonEmptyString(body?.error);
  const description = readNonEmptyString(body?.error_description);
  if (error && description) return `${prefix}: ${error} (${description})`;
  if (error) return `${prefix}: ${error}`;
  const safeBody = bodyText.length > 0 ? ` ${bodyText}` : "";
  return `${prefix}: HTTP ${status}${safeBody}`;
}
