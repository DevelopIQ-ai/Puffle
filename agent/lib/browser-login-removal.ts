import * as memory from "@puffle/memory";
import { browserLoginOwnerMatches } from "./browser-login-owner.ts";
import { requestChatStop } from "./console-store.ts";
import { stopCloudBrowser } from "./browser-cloud.ts";

export interface BrowserLoginRemovalScope {
  readonly orgId: string;
  readonly sessionId: string;
  readonly principalId: string;
}

const RUN_COMPUTER_PREFIX = (orgId: string) => `automation-run-computer:${orgId}:`;

function normalizedSite(value: string): string {
  if (value.length > 253 || /[\u0000-\u0020/\\@?#]/u.test(value)) throw new Error("Invalid website.");
  const parsed = new URL(`https://${value}/`);
  if (parsed.hostname !== value.toLowerCase() || parsed.port || parsed.username || parsed.password) throw new Error("Invalid website.");
  return parsed.hostname;
}

async function verifyOwner(scope: BrowserLoginRemovalScope): Promise<void> {
  if (!scope.principalId.startsWith("clerk:")) throw new Error("Saved login ownership could not be verified.");
  const [identity, tenant] = await Promise.all([
    memory.sessionOwnerIdentity(scope.sessionId), memory.getTenant(scope.orgId)
  ]);
  if (!browserLoginOwnerMatches(identity, scope) || !tenant) {
    throw new Error("Saved login ownership could not be verified.");
  }
}

/**
 * Authenticated owner entrypoint. `withConsoleOrg` and the chat owner check
 * must already have verified the current organization and human caller.
 */
export async function removeSavedBrowserLoginForOwner(scope: BrowserLoginRemovalScope, site: string): Promise<memory.BrowserLoginInventory> {
  await verifyOwner(scope);
  const host = normalizedSite(site);
  const existing = await memory.browserLoginRemovalStatus(scope.orgId, scope.principalId);
  if (!existing.some(removal => removal.site === host && removal.status === "pending")) {
    await memory.startBrowserLoginRemoval(scope.orgId, scope.principalId, host);
  }
  await memory.markAutomationBrowserAccessRemoved({ orgId: scope.orgId, principalId: scope.principalId, site: host });
  await retrySavedBrowserLoginRemovals(scope.orgId, scope.principalId);
  return memory.browserLoginInventory(scope.orgId, scope.principalId);
}

/**
 * Trusted workspace-cleanup seam for membership-loss/profile-retirement
 * handlers. The caller supplies an org and principal already resolved from a
 * verified Clerk event; this deliberately does not require departed membership.
 */
export async function retrySavedBrowserLoginRemovals(orgId: string, principalId: string): Promise<memory.BrowserLoginInventory> {
  if (!principalId.startsWith("clerk:")) throw new Error("Saved login ownership could not be verified.");
  const pending = (await memory.browserLoginRemovalStatus(orgId, principalId)).filter(removal => removal.status === "pending");
  if (pending.length === 0) return memory.browserLoginInventory(orgId, principalId);
  for (const removal of pending) {
    await memory.markAutomationBrowserAccessRemoved({ orgId, principalId, site: removal.site });
  }
  const tenant = await memory.getTenant(orgId);
  if (!tenant) return memory.browserLoginInventory(orgId, principalId);

  let taskStopPending = false;
  const sessionIds = await memory.browserLoginRemovalSessions(orgId, principalId);
  const affectedSessions = new Set(sessionIds);
  await memory.withTenantDatabase(tenant.postgresUrl, async () => {
    for (const computerSessionId of sessionIds) {
      const runPrefix = RUN_COMPUTER_PREFIX(orgId);
      if (computerSessionId.startsWith(runPrefix)) {
        const runId = computerSessionId.slice(runPrefix.length);
        const run = await memory.getAutomationDefinitionRun(orgId, runId);
        if (!run || run.sessionId === null) {
          taskStopPending = true;
        } else if (run.status === "running") {
          await requestChatStop(orgId, run.sessionId);
          // The durable run remains authoritative until its own terminal
          // event. A stop request alone is not proof that the task has stopped.
          taskStopPending = true;
        } else if (run.status === "queued") {
          // No run state is forged here. Keep removal pending until the
          // scheduler settles this run through its normal lifecycle.
          taskStopPending = true;
        } else if (await requestChatStop(orgId, run.sessionId) === "accepted") {
          // A terminal run record does not prove its separate Eve chat turn
          // settled. Fence an active turn and wait for a later retry to see
          // no_active_turn before releasing the removal.
          taskStopPending = true;
        }
      } else if (await requestChatStop(orgId, computerSessionId) === "accepted") {
        taskStopPending = true;
      }
    }

    const browsers = await memory.privateCloudBrowsersForMember(orgId, principalId);
    for (const browser of browsers) {
      if (!affectedSessions.has(browser.sessionId)) continue;
      // A creating allocation has no confirmed provider id yet. Its creator
      // will stop a late result after the admission fence makes publication
      // fail; keep the owner-visible removal pending until the row settles.
      if (browser.status === "creating" || browser.browserId === null) continue;
      await stopCloudBrowser(orgId, browser.sessionId, browser).catch(() => undefined);
    }
    for (const sessionId of sessionIds) {
      const browser = await memory.cloudBrowser(orgId, sessionId);
      if (!browser) continue;
      if (browser.status === "stopped") {
        // Idle cleanup can leave a stopped tenant binding with an outstanding
        // control-plane generation fence after an uncertain provider stop.
        // Retry that exact provider binding; the tenant status alone is not
        // evidence that the external browser is gone.
        const authority = await memory.browserLoginSession(orgId, sessionId, principalId);
        if (authority?.stoppingGeneration !== null && authority?.stoppingGeneration !== undefined) {
          await stopCloudBrowser(orgId, sessionId, browser).catch(() => undefined);
          const retried = await memory.browserLoginSession(orgId, sessionId, principalId);
          if (retried?.stoppingGeneration !== null && retried?.stoppingGeneration !== undefined) taskStopPending = true;
        }
        continue;
      }
      if (browser.status === "creating") { taskStopPending = true; continue; }
      if (browser.memberKey !== principalId || browser.privateLogin !== true || browser.browserId === null) {
        taskStopPending = true;
        continue;
      }
    }
  });

  if (taskStopPending) return memory.browserLoginInventory(orgId, principalId);

  const stillLive = await memory.withTenantDatabase(tenant.postgresUrl, async () => {
    const browsers = await memory.privateCloudBrowsersForMember(orgId, principalId);
    if (browsers.some(browser => affectedSessions.has(browser.sessionId))) return true;
    for (const sessionId of sessionIds) {
      const browser = await memory.cloudBrowser(orgId, sessionId);
      if (browser && browser.status !== "stopped") return true;
      const authority = await memory.browserLoginSession(orgId, sessionId, principalId);
      if (authority?.stoppingGeneration !== null && authority?.stoppingGeneration !== undefined) return true;
    }
    return false;
  });
  if (stillLive) return memory.browserLoginInventory(orgId, principalId);

  for (const sessionId of sessionIds) {
    await memory.confirmBrowserLoginRemovalSessionCleanup(orgId, principalId, sessionId);
  }
  for (const removal of pending) {
    await memory.completeBrowserLoginRemoval(orgId, principalId, removal.site, removal.epoch);
  }
  return memory.browserLoginInventory(orgId, principalId);
}
