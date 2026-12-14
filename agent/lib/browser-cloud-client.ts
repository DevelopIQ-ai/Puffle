import { browserEvent, browserStep, type BrowserTraceFields } from "./browser-trace.ts";

const API_ORIGIN = "https://api.browser-use.com";
const BROWSERS_PATH = "/api/v4/browsers";
const PROFILES_PATH = "/api/v4/profiles";
const RESPONSE_LIMIT = 64 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export type CloudFailureCode =
  | "provider_insufficient_credits"
  | "provider_invalid_response"
  | "provider_not_found"
  | "provider_rate_limited"
  | "provider_rejected"
  | "provider_stop_uncertain"
  | "provider_timeout"
  | "provider_unavailable";
export type CloudFailure = { ok: false; code: CloudFailureCode; retryable: boolean };

export interface CloudBrowserSession {
  id: string;
  status: "active" | "stopped";
  cdpUrl: string | null;
  liveUrl: string | null;
  timeoutAt: Date | null;
  /** Presigned download for the finished session video; the provider signs a fresh one on each inspect once processing completes. */
  recordingUrl: string | null;
  /** False is terminal: this session will never produce a recording. Null while the post-stop upload is still processing. */
  recordingAvailable: boolean | null;
}

export type CreateBrowserResult = { ok: true; browser: CloudBrowserSession } | CloudFailure;
export type InspectBrowserResult = { ok: true; browser: CloudBrowserSession } | CloudFailure;
export type AccountCreditsResult = { ok: true; balanceUsd: number } | CloudFailure;
export type StopBrowserResult = { ok: true; stopped: true; confirmation: "stopped" | "provider_not_found"; finishedAt?: Date } | CloudFailure;
export type CreateProfileResult = { ok: true; profileId: string } | CloudFailure;

export interface CloudProfile {
  id: string;
  /** Server-side write time; a save that landed after a stop moves it past the stop's time. */
  updatedAt: Date;
  lastUsedAt: Date | null;
  cookieDomains: string[];
}
export type GetProfileResult = { ok: true; profile: CloudProfile } | CloudFailure;
export type DeleteProfileResult = { ok: true; confirmation: "deleted" | "provider_not_found" } | CloudFailure;

export interface CloudBrowserClient {
  getAccountCredits?(secret: string, options: { deadline: number; signal?: AbortSignal }): Promise<AccountCreditsResult>;
  createBrowser(
    secret: string,
    options: {
      browserScreenHeight?: number;
      browserScreenWidth?: number;
      deadline: number;
      signal?: AbortSignal;
      profileId?: string;
      proxyCountryCode?: string | null;
      timeoutMinutes: number;
      metadata?: Record<string, string>;
      enableRecording?: boolean;
    }
  ): Promise<CreateBrowserResult>;
  getBrowser(secret: string, browserId: string, options: { deadline: number; signal?: AbortSignal }): Promise<InspectBrowserResult>;
  stopBrowser(secret: string, browserId: string, options: { deadline: number; signal?: AbortSignal }): Promise<StopBrowserResult>;
  createProfile(
    secret: string,
    options: { deadline: number; signal?: AbortSignal; name?: string; userId?: string }
  ): Promise<CreateProfileResult>;
  getProfile(
    secret: string,
    profileId: string,
    options: { deadline: number; signal?: AbortSignal }
  ): Promise<GetProfileResult>;
  deleteProfile?(
    secret: string,
    profileId: string,
    options: { deadline: number; signal?: AbortSignal }
  ): Promise<DeleteProfileResult>;
}

interface CloudDependencies { fetch?: typeof fetch; requestTimeoutMs?: number }
type RequestMethod = "GET" | "PATCH" | "POST" | "DELETE";
const ERROR_BODY_LIMIT = 2_048;

/** A fixed name for each provider operation, so traces group without parsing paths. */
function providerOperation(method: RequestMethod, path: string): { name: string; resourceId?: string } {
  const [, collection, id] = /^\/api\/v4\/(browsers|profiles)(?:\/([^/]+))?$/u.exec(path) ?? [];
  const resourceId = id === undefined ? undefined : decodeURIComponent(id);
  if (collection === "browsers") {
    const name = id === undefined ? "create_browser" : method === "PATCH" ? "stop_browser" : "get_browser";
    return { name, ...(resourceId !== undefined && UUID.test(resourceId) ? { resourceId } : {}) };
  }
  if (collection === "profiles") {
    const name = id === undefined ? "create_profile" : method === "DELETE" ? "delete_profile" : "get_profile";
    return { name, ...(resourceId !== undefined && UUID.test(resourceId) ? { resourceId } : {}) };
  }
  return { name: path === "/api/v2/billing/account" ? "account_credits" : "other" };
}

/** Reads at most `limit` bytes of the body and cancels the rest, so a large error page is never buffered. */
async function boundedText(response: Response, limit: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(Math.min(size, limit));
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= bytes.length) break;
    const part = chunk.subarray(0, bytes.length - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return new TextDecoder("utf-8").decode(bytes);
}

/**
 * The provider's own explanation of a refusal, bounded. It is diagnostic text
 * for the trace only; the code the caller sees is still the fixed failure.
 */
async function providerErrorDetail(response: Response): Promise<string | undefined> {
  try {
    const text = await boundedText(response, ERROR_BODY_LIMIT);
    if (!text) return undefined;
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      const detail = data.detail ?? data.message ?? data.error;
      return typeof detail === "string" ? detail : JSON.stringify(detail ?? data);
    } catch { return text; }
  } catch { return undefined; }
}

function validUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function failureForStatus(status: number): CloudFailure {
  if (status === 402) return { ok: false, code: "provider_insufficient_credits", retryable: false };
  if (status === 404) return { ok: false, code: "provider_not_found", retryable: false };
  if (status === 429) return { ok: false, code: "provider_rate_limited", retryable: true };
  if (status >= 400 && status < 500) return { ok: false, code: "provider_rejected", retryable: false };
  return { ok: false, code: "provider_unavailable", retryable: status >= 500 };
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > RESPONSE_LIMIT) throw new Error("invalid_response");
  if (response.body === null) throw new Error("invalid_response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > RESPONSE_LIMIT) { await reader.cancel(); throw new Error("invalid_response"); }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
}

function boundedUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "wss:") && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

function boundedDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Only a verified terminal response can supply the profile-save boundary. */
function browserFinishTime(data: unknown): { finishedAt?: Date } {
  const record = data as Record<string, unknown>;
  const startedAt = boundedDate(record.startedAt), finishedAt = boundedDate(record.finishedAt);
  return startedAt !== null && finishedAt !== null && finishedAt >= startedAt && finishedAt.getTime() <= Date.now()
    ? { finishedAt } : {};
}

function parseBrowser(data: unknown): CloudBrowserSession | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (!validUuid(record.id)) return null;
  if (record.status !== "active" && record.status !== "stopped") return null;
  const cdpUrl = record.cdpUrl === undefined || record.cdpUrl === null ? null : boundedUrl(record.cdpUrl);
  const liveUrl = record.liveUrl === undefined || record.liveUrl === null ? null : boundedUrl(record.liveUrl);
  if ((record.cdpUrl !== undefined && record.cdpUrl !== null && cdpUrl === null) ||
      (record.liveUrl !== undefined && record.liveUrl !== null && liveUrl === null)) return null;
  const recordingUrl = record.recordingUrl === undefined || record.recordingUrl === null ? null : boundedUrl(record.recordingUrl);
  if (record.recordingUrl !== undefined && record.recordingUrl !== null && recordingUrl === null) return null;
  const recordingAvailable = typeof record.recordingAvailable === "boolean" ? record.recordingAvailable : null;
  return { id: record.id, status: record.status, cdpUrl, liveUrl, timeoutAt: boundedDate(record.timeoutAt), recordingUrl, recordingAvailable };
}

/** A 2xx answer the client could not use. The trace keeps which check failed. */
function invalidResponse(operation: string, check: string): CloudFailure {
  browserEvent("provider.invalid_response", { operation, check });
  return { ok: false, code: "provider_invalid_response", retryable: false };
}

/** What the provider reported about a browser, without its bearer endpoints. */
function noteBrowserState(operation: string, browser: CloudBrowserSession): void {
  browserEvent("provider.browser_state", {
    operation,
    provider_browser_id: browser.id,
    status: browser.status,
    has_cdp_url: browser.cdpUrl !== null,
    has_live_url: browser.liveUrl !== null,
    timeout_at: browser.timeoutAt?.toISOString(),
    recording_available: browser.recordingAvailable ?? undefined
  });
}

function parseProfileId(data: unknown): string | null {
  if (typeof data !== "object" || data === null) return null;
  const id = (data as Record<string, unknown>).id;
  return validUuid(id) ? id : null;
}

function parseProfile(data: unknown): CloudProfile | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (!validUuid(record.id)) return null;
  /* updatedAt is the settle signal, so a response without a readable one is
     unusable rather than a null to guess around. */
  const updatedAt = boundedDate(record.updatedAt);
  if (updatedAt === null) return null;
  const lastUsedAt = record.lastUsedAt === undefined || record.lastUsedAt === null ? null : boundedDate(record.lastUsedAt);
  if (record.lastUsedAt !== undefined && record.lastUsedAt !== null && lastUsedAt === null) return null;
  const domains = record.cookieDomains;
  if (domains !== undefined && domains !== null
      && (!Array.isArray(domains) || domains.some(domain => typeof domain !== "string" || domain.length === 0 || domain.length > 255))) {
    return null;
  }
  return {
    id: record.id,
    updatedAt,
    lastUsedAt,
    cookieDomains: Array.isArray(domains) ? domains : []
  };
}

/**
 * The standalone-browser slice of the provider's v4 contract: create, inspect,
 * and stop managed browsers plus their saved-login profiles. Their agent and
 * task APIs are deliberately absent: puffle is the only planner.
 */
export function cloudBrowserClient(dependencies: CloudDependencies = {}): CloudBrowserClient & { deleteProfile: NonNullable<CloudBrowserClient["deleteProfile"]> } {
  const fetchImpl = dependencies.fetch ?? fetch;
  const requestTimeoutMs = dependencies.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  async function request(
    secret: string,
    method: RequestMethod,
    path: string,
    options: { deadline: number; signal?: AbortSignal; body?: unknown; notFoundIsOk?: boolean; require204?: boolean }
  ): Promise<{ ok: true; data: unknown } | CloudFailure> {
    const operation = providerOperation(method, path);
    const facts: Record<string, BrowserTraceFields[string]> = {
      method,
      ...(operation.resourceId === undefined ? {} : { provider_resource_id: operation.resourceId }),
      deadline_ms: Math.max(0, options.deadline - Date.now())
    };
    return browserStep(`provider.${operation.name}`, async () => {
      const result = await sendRequest(secret, method, path, options, facts);
      facts.ok = result.ok;
      if (!result.ok) Object.assign(facts, { failure_code: result.code, retryable: result.retryable });
      return result;
    }, () => facts);
  }

  async function sendRequest(
    secret: string,
    method: RequestMethod,
    path: string,
    options: { deadline: number; signal?: AbortSignal; body?: unknown; notFoundIsOk?: boolean; require204?: boolean },
    facts: Record<string, BrowserTraceFields[string]>
  ): Promise<{ ok: true; data: unknown } | CloudFailure> {
    const controller = new AbortController();
    const remaining = Math.max(0, options.deadline - Date.now());
    const timeout = setTimeout(() => controller.abort(new Error("provider_timeout")), Math.min(requestTimeoutMs, remaining));
    const detach = options.signal?.addEventListener("abort", () => controller.abort(new Error("aborted")), { once: true });
    try {
      const response = await fetchImpl(`${API_ORIGIN}${path}`, {
        method,
        headers: {
          "X-Browser-Use-API-Key": secret,
          "Content-Type": "application/json"
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal: controller.signal
      });
      facts.http_status = response.status;
      const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id");
      if (requestId !== null && /^[A-Za-z0-9_.:-]{1,128}$/u.test(requestId)) facts.provider_request_id = requestId;
      if (!response.ok) {
        const failure = failureForStatus(response.status);
        if (options.notFoundIsOk === true && failure.code === "provider_not_found") return { ok: true, data: null };
        facts.provider_error = await providerErrorDetail(response);
        return failure;
      }
      if (options.require204 === true) {
        return response.status === 204
          ? { ok: true, data: { noContent: true } }
          : invalidResponse(providerOperation(method, path).name, `status_${response.status}_not_204`);
      }
      try {
        return { ok: true, data: await boundedJson(response) };
      } catch (error) {
        facts.parse_error = error instanceof Error ? error.message : String(error);
        return { ok: false, code: "provider_invalid_response", retryable: false };
      }
    } catch (error) {
      facts.transport_error_name = error instanceof Error ? error.name : typeof error;
      facts.transport_error_message = error instanceof Error ? error.message : String(error);
      const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : undefined;
      if (cause instanceof Error) facts.transport_error_cause = `${(cause as Error & { code?: unknown }).code ?? cause.name}: ${cause.message}`;
      if (error instanceof Error && (error.message === "provider_timeout" || error.name === "TimeoutError" || error.name === "AbortError")) {
        return { ok: false, code: "provider_timeout", retryable: true };
      }
      return { ok: false, code: "provider_unavailable", retryable: true };
    } finally {
      clearTimeout(timeout);
      if (detach !== undefined) options.signal?.removeEventListener("abort", detach);
    }
  }

  return {
    async getAccountCredits(secret, options) {
      const result = await request(secret, "GET", "/api/v2/billing/account", options);
      if (!result.ok) return result;
      const balance = (result.data as { totalCreditsBalanceUsd?: unknown } | null)?.totalCreditsBalanceUsd;
      if (typeof balance === "number" && Number.isFinite(balance)) {
        browserEvent("provider.account_credits", { balance_usd: balance });
        return { ok: true, balanceUsd: balance };
      }
      return invalidResponse("account_credits", "balance_missing");
    },
    async createBrowser(secret, options) {
      const body: Record<string, unknown> = {
        timeout: Math.max(1, Math.min(240, Math.floor(options.timeoutMinutes))),
        ...(options.browserScreenHeight === undefined ? {} : { browserScreenHeight: options.browserScreenHeight }),
        ...(options.browserScreenWidth === undefined ? {} : { browserScreenWidth: options.browserScreenWidth }),
        ...(options.profileId === undefined ? {} : { profileId: options.profileId }),
        ...(options.proxyCountryCode === undefined ? {} : { proxyCountryCode: options.proxyCountryCode }),
        ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
        ...(options.enableRecording === undefined ? {} : { enableRecording: options.enableRecording })
      };
      const result = await request(secret, "POST", BROWSERS_PATH, { deadline: options.deadline, signal: options.signal, body });
      if (!result.ok) return result;
      const browser = parseBrowser(result.data);
      if (browser === null) return invalidResponse("create_browser", "browser_unparsed");
      noteBrowserState("create_browser", browser);
      if (browser.cdpUrl === null) return invalidResponse("create_browser", "cdp_url_missing");
      return { ok: true, browser };
    },
    async getBrowser(secret, browserId, options) {
      const result = await request(secret, "GET", `${BROWSERS_PATH}/${browserId}`, { deadline: options.deadline, signal: options.signal });
      if (!result.ok) return result;
      const browser = parseBrowser(result.data);
      if (browser === null) return invalidResponse("get_browser", "browser_unparsed");
      if (browser.id !== browserId) return invalidResponse("get_browser", "browser_id_mismatch");
      noteBrowserState("get_browser", browser);
      return { ok: true, browser };
    },
    async stopBrowser(secret, browserId, options) {
      if (!validUuid(browserId)) return { ok: false, code: "provider_invalid_response", retryable: false };
      const result = await request(secret, "PATCH", `${BROWSERS_PATH}/${browserId}`, {
        deadline: options.deadline,
        signal: options.signal,
        body: { action: "stop" },
        notFoundIsOk: true
      });
      if (result.ok && result.data === null) return { ok: true, stopped: true, confirmation: "provider_not_found" };
      if (result.ok) {
        const patched = parseBrowser(result.data);
        if (patched !== null && patched.id === browserId && patched.status === "stopped") {
          return { ok: true, stopped: true, confirmation: "stopped", ...browserFinishTime(result.data) };
        }
      }

      /* PATCH success only confirms the state when the exact requested browser
         is reported stopped. Otherwise inspect that exact id once under the
         same deadline. An accepted or malformed stop response is not proof.
       */
      const inspected = await request(secret, "GET", `${BROWSERS_PATH}/${browserId}`, {
        deadline: options.deadline,
        signal: options.signal,
        notFoundIsOk: true
      });
      if (inspected.ok && inspected.data === null) return { ok: true, stopped: true, confirmation: "provider_not_found" };
      let observed: string = inspected.ok ? "unparsed" : inspected.code;
      if (inspected.ok) {
        const browser = parseBrowser(inspected.data);
        if (browser !== null && browser.id === browserId && browser.status === "stopped") {
          return { ok: true, stopped: true, confirmation: "stopped", ...browserFinishTime(inspected.data) };
        }
        if (browser !== null) observed = browser.id === browserId ? browser.status : "browser_id_mismatch";
      }
      browserEvent("provider.stop_uncertain", { provider_browser_id: browserId, patch_result: result.ok ? "accepted" : result.code, inspected: observed });
      return { ok: false, code: "provider_stop_uncertain", retryable: true };
    },
    async createProfile(secret, options) {
      const body: Record<string, unknown> = {
        ...(options.name === undefined ? {} : { name: options.name.slice(0, 100) }),
        ...(options.userId === undefined ? {} : { userId: options.userId.slice(0, 255) })
      };
      const result = await request(secret, "POST", PROFILES_PATH, { deadline: options.deadline, signal: options.signal, body });
      if (!result.ok) return result;
      const profileId = parseProfileId(result.data);
      return profileId === null ? invalidResponse("create_profile", "profile_id_missing") : { ok: true, profileId };
    },
    async getProfile(secret, profileId, options) {
      const result = await request(secret, "GET", `${PROFILES_PATH}/${profileId}`, { deadline: options.deadline, signal: options.signal });
      if (!result.ok) return result;
      const profile = parseProfile(result.data);
      if (profile === null) return invalidResponse("get_profile", "profile_unparsed");
      if (profile.id !== profileId) return invalidResponse("get_profile", "profile_id_mismatch");
      browserEvent("provider.profile_state", { provider_profile_id: profile.id, updated_at: profile.updatedAt.toISOString(),
        last_used_at: profile.lastUsedAt?.toISOString(), cookie_domain_count: profile.cookieDomains.length });
      return { ok: true, profile };
    },
    async deleteProfile(secret, profileId, options) {
      if (!validUuid(profileId)) return { ok: false, code: "provider_invalid_response", retryable: false };
      const result = await request(secret, "DELETE", `${PROFILES_PATH}/${encodeURIComponent(profileId)}`, {
        deadline: options.deadline,
        signal: options.signal,
        notFoundIsOk: true,
        require204: true,
      });
      if (!result.ok) return result;
      return { ok: true, confirmation: result.data === null ? "provider_not_found" : "deleted" };
    }
  };
}
