import * as memory from "@puffle/memory";
import { cloudBrowserConfigured, stopIdleCloudBrowsers } from "./browser-cloud.ts";

const PREVIEW_SWEEP_INTERVAL_MS = 2 * 60_000;
const lastSweep = new Map<string, number>();

export function previewCloudBrowserSweepDue(orgId: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VERCEL_ENV !== "preview") return false;
  const last = lastSweep.get(orgId);
  if (last !== undefined && now - last < PREVIEW_SWEEP_INTERVAL_MS) return false;
  lastSweep.set(orgId, now);
  return true;
}

export async function sweepPreviewCloudBrowsers(orgId: string): Promise<void> {
  if (!cloudBrowserConfigured()) return;
  try {
    const tenant = await memory.getTenant(orgId);
    if (tenant === null || tenant.status !== "active") return;
    await memory.withTenant(tenant, () => stopIdleCloudBrowsers(orgId));
  } catch (cause) {
    console.warn("preview cloud browser sweep failed", { orgId, cause });
  }
}
