import { createControlPlaneCodexSecretStore, type CodexSecretStore } from "./codex-secret-store.ts";
import { createPersonalCodexTokenBroker, type PersonalCodexBrokerOptions } from "./codex-token-broker.ts";
import type { PersonalCodexCredentialRef } from "./codex-model.ts";

// Match OpenAI's backend-client ChatGptApi rate_limit_status_url.
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const USAGE_TIMEOUT_MS = 8_000;

export interface PersonalCodexUsageLimit {
  label: string;
  remainingPercent: number;
  resetsAt: string | null;
}

export interface PersonalCodexUsage {
  available: boolean | null;
  limits: PersonalCodexUsageLimit[];
}

export interface PersonalCodexUsageOptions extends PersonalCodexBrokerOptions {
  store?: CodexSecretStore;
  usageUrl?: string;
  timeoutMs?: number;
}

interface RawUsageWindow {
  used_percent?: unknown;
  limit_window_seconds?: unknown;
  reset_at?: unknown;
}

interface RawUsageResponse {
  rate_limit?: {
    allowed?: unknown;
    limit_reached?: unknown;
    primary_window?: RawUsageWindow | null;
    secondary_window?: RawUsageWindow | null;
  } | null;
}

/** Reads only the safe usage summary that the Codex clients show to the account owner. */
export async function readPersonalCodexUsage(
  ref: PersonalCodexCredentialRef,
  options: PersonalCodexUsageOptions = {}
): Promise<PersonalCodexUsage> {
  // Bound the whole operation, including credential refresh and response bodies.
  // One stalled account must not hold the organization's entire popup open.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Codex usage request timed out");
      controller.abort(error);
      reject(error);
    }, options.timeoutMs ?? USAGE_TIMEOUT_MS);
  });
  const fetchImpl = options.fetch ?? globalThis.fetch;
  try {
    return await Promise.race([readUsage(ref, {
      ...options,
      fetch: (input, init) => fetchImpl(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
      })
    }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function readUsage(
  ref: PersonalCodexCredentialRef,
  options: PersonalCodexUsageOptions
): Promise<PersonalCodexUsage> {
  const { store, usageUrl = CODEX_USAGE_URL, fetch: fetchOption, ...brokerOptions } = options;
  const fetchImpl = fetchOption ?? globalThis.fetch;
  const broker = createPersonalCodexTokenBroker(
    ref,
    store ?? createControlPlaneCodexSecretStore(),
    { ...brokerOptions, fetch: fetchImpl }
  );

  const request = async (reason: "request" | "rejected"): Promise<Response> => {
    const token = await broker.getToken({ reason });
    return fetchImpl(usageUrl, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token.token}`,
        ...(token.accountId === undefined ? {} : { "ChatGPT-Account-Id": token.accountId })
      }
    });
  };

  let response = await request("request");
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    response = await request("rejected");
  }
  if (!response.ok) throw new Error(`Codex usage request failed with ${response.status}`);

  const body = await response.json() as RawUsageResponse;
  const windows = [body.rate_limit?.primary_window, body.rate_limit?.secondary_window];
  const allowed = typeof body.rate_limit?.allowed === "boolean"
    ? body.rate_limit.allowed
    : typeof body.rate_limit?.limit_reached === "boolean"
      ? !body.rate_limit.limit_reached
      : null;
  return {
    available: allowed,
    limits: windows.flatMap((window) => {
      if (window === null || window === undefined || typeof window.used_percent !== "number") return [];
      const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - window.used_percent)));
      const windowSeconds = typeof window.limit_window_seconds === "number" ? window.limit_window_seconds : null;
      const resetSeconds = typeof window.reset_at === "number" ? window.reset_at : null;
      return [{
        label: usageWindowLabel(windowSeconds),
        remainingPercent,
        resetsAt: resetSeconds === null ? null : new Date(resetSeconds * 1000).toISOString()
      }];
    })
  };
}

function usageWindowLabel(seconds: number | null): string {
  if (seconds === null) return "Usage";
  const hours = Math.round(seconds / 3600);
  if (hours === 168) return "Weekly";
  if (hours >= 24 && hours % 24 === 0) return `${hours / 24} day`;
  return `${hours} hour`;
}
