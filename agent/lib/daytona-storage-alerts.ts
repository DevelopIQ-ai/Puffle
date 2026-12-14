import { claimDaytonaStorageAlert, finishDaytonaStorageAlert } from "@puffle/memory";
import { errorAlertWebhook } from "./error-alert-routing.ts";

type DaytonaStorageState = "healthy" | "warning" | "urgent" | "critical";

export interface DaytonaStorageAlert {
  state: DaytonaStorageState;
  detail: string;
}

interface DaytonaRegionUsage {
  regionId: string;
  sandboxClass: string;
  totalDiskQuota: number;
  currentDiskUsage: number;
}

interface DaytonaUsageOverview {
  regionUsage: DaytonaRegionUsage[];
}

export function daytonaStorageMonitorConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.DAYTONA_API_KEY?.trim() && env.DAYTONA_ORGANIZATION_ID?.trim() && env.PUFFLE_DAYTONA_STORAGE_TARGET?.trim()
  );
}

function alertState(ratio: number): DaytonaStorageState {
  if (ratio >= 0.95) return "critical";
  if (ratio >= 0.85) return "urgent";
  if (ratio >= 0.7) return "warning";
  return "healthy";
}

function usageOverview(value: unknown): DaytonaUsageOverview | null {
  if (!value || typeof value !== "object" || !Array.isArray((value as { regionUsage?: unknown }).regionUsage)) return null;
  const regionUsage = (value as { regionUsage: unknown[] }).regionUsage.flatMap((entry): DaytonaRegionUsage[] => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.regionId !== "string" || typeof row.sandboxClass !== "string" ||
      !Number.isFinite(row.totalDiskQuota) || !Number.isFinite(row.currentDiskUsage) ||
      (row.totalDiskQuota as number) <= 0 || (row.currentDiskUsage as number) < 0) return [];
    return [{ regionId: row.regionId, sandboxClass: row.sandboxClass,
      totalDiskQuota: row.totalDiskQuota as number, currentDiskUsage: row.currentDiskUsage as number }];
  });
  return { regionUsage };
}

/**
 * Computers are linux vms, and older ones are containers until their retention
 * ends. Daytona keeps a separate quota for each class in a region, so the alert
 * follows whichever of the two is fuller.
 */
const COMPUTER_CLASSES = new Set(["linux-vm", "container"]);

function fullestComputerQuota(rows: readonly DaytonaRegionUsage[], target: string): DaytonaRegionUsage | null {
  let fullest: DaytonaRegionUsage | null = null;
  for (const row of rows) {
    if (row.regionId !== target || !COMPUTER_CLASSES.has(row.sandboxClass)) continue;
    if (fullest === null || row.currentDiskUsage / row.totalDiskQuota > fullest.currentDiskUsage / fullest.totalDiskQuota) {
      fullest = row;
    }
  }
  return fullest;
}

function usageUrl(env: NodeJS.ProcessEnv): URL {
  const endpoint = new URL(env.DAYTONA_API_URL?.trim() || "https://app.daytona.io/api");
  if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("invalid Daytona API endpoint");
  }
  const organizationId = env.DAYTONA_ORGANIZATION_ID!.trim();
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/, "")}/organizations/${encodeURIComponent(organizationId)}/usage`;
  return endpoint;
}

/** Reads Daytona's authoritative quota, never a sandbox-count estimate. */
export async function checkDaytonaStorageAlert(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<DaytonaStorageAlert | null> {
  try {
    if (!daytonaStorageMonitorConfigured(env)) throw new Error("monitor not configured");
    const response = await fetchImpl(usageUrl(env), {
      method: "GET", redirect: "error", headers: { authorization: `Bearer ${env.DAYTONA_API_KEY!.trim()}` },
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Daytona usage request failed");
    }
    const usage = usageOverview(await response.json());
    const target = env.PUFFLE_DAYTONA_STORAGE_TARGET!.trim();
    const row = fullestComputerQuota(usage?.regionUsage ?? [], target);
    if (!row) throw new Error("Daytona computer quota unavailable");
    const ratio = row.currentDiskUsage / row.totalDiskQuota;
    return {
      state: alertState(ratio),
      detail: `${row.currentDiskUsage} of ${row.totalDiskQuota} GiB ${row.sandboxClass} storage used (${Math.round(ratio * 100)}%).`
    };
  } catch {
    // Keep quota-read failures in logs. They must not masquerade as a storage
    // recovery when the next successful observation is healthy.
    console.error("daytona_storage_usage_check_failed");
    return null;
  }
}

const label = (value: string) => value.replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 100);

export async function deliverDaytonaStorageAlert(input: {
  environment: string;
  alert: DaytonaStorageAlert;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  claim?: typeof claimDaytonaStorageAlert;
  finish?: typeof finishDaytonaStorageAlert;
}): Promise<void> {
  const env = input.env ?? process.env;
  const webhook = errorAlertWebhook(env, "executor");
  if (!webhook) {
    console.error("daytona_storage_alert_delivery_not_configured");
    return;
  }
  const claim = input.claim ?? claimDaytonaStorageAlert;
  const finish = input.finish ?? finishDaytonaStorageAlert;
  let token: string | null = null;
  try {
    token = await claim(input.environment, input.alert.state);
    if (!token) return;
    const status = input.alert.state === "healthy" ? "recovered" : input.alert.state.replaceAll("_", " ");
    const impact = input.alert.state === "healthy" ? "Daytona storage is below the configured warning threshold."
      : "New Puffle sandboxes may be unable to start when Daytona storage is exhausted.";
    const text = [
      `Puffle Daytona storage: ${status}`,
      `Environment: ${label(input.environment)}`,
      `Impact: ${impact}`,
      "Operation: daytona.storage",
      `Reason: ${input.alert.detail} (daytona_storage_${input.alert.state})`,
      "Affected workspaces: unknown (shared Daytona infrastructure)",
      "<https://app.daytona.io/dashboard/limits|Open Daytona limits>"
    ].join("\n");
    const response = await (input.fetch ?? fetch)(webhook, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, mrkdwn: false, unfurl_links: false }), signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error("Slack alert delivery failed");
    await finish(input.environment, token, true);
  } catch {
    console.error("daytona_storage_alert_delivery_failed");
    if (token) await finish(input.environment, token, false).catch(() => undefined);
  }
}
