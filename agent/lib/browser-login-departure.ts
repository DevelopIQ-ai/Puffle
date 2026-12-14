import * as memory from "@puffle/memory";

export interface BrowserLoginWorkspaceDeparture {
  readonly orgId: string;
  readonly clerkUserId: string;
  readonly sourceVersion: number;
}

export type BrowserLoginWorkspaceDepartureState = "complete" | "pending" | "stale";

const runComputerPrefix = (orgId: string) => `automation-run-computer:${orgId}:`;

/**
 * Retry cleanup for a signed, persisted membership event. The memory fence is
 * installed before this method runs. This method only observes existing
 * pending epochs and cancelled private consumers, and returns no site data.
 */
export async function retryBrowserLoginWorkspaceDeparture(
  input: BrowserLoginWorkspaceDeparture
): Promise<BrowserLoginWorkspaceDepartureState> {
  const { orgId, clerkUserId, sourceVersion } = input;
  if (!orgId || !clerkUserId || clerkUserId.startsWith("clerk:")
      || !Number.isSafeInteger(sourceVersion) || sourceVersion < 0) return "stale";
  const principalId = `clerk:${clerkUserId}`;
  const currentEvent = () => memory.browserLoginMembershipEventCurrent(orgId, clerkUserId, sourceVersion, false);

  // The accepted fence installed the site tombstones and session epochs in
  // one transaction. Reuse the established retry path for those consumers.
  const { retrySavedBrowserLoginRemovals } = await import("./browser-login-removal.ts");
  await retrySavedBrowserLoginRemovals(orgId, principalId);

  // Malformed or legacy scope can leave a cancelled consumer without a
  // recognizable site epoch. Stop those exact private sessions too, and keep
  // them pending rather than inventing a site or claiming cleanup completed.
  const [allPendingConsumers, removalConsumers] = await Promise.all([
    memory.browserLoginWorkspaceDepartureSessions(orgId, principalId),
    memory.browserLoginRemovalSessions(orgId, principalId)
  ]);
  const removalIds = new Set(removalConsumers);
  const unscoped = new Set(allPendingConsumers.filter(sessionId => !removalIds.has(sessionId)));
  if (unscoped.size > 0) {
    const tenant = await memory.getTenant(orgId);
    if (!tenant) return "pending";
    const [{ requestChatStop }, { stopCloudBrowser }] = await Promise.all([
      import("./console-store.ts"), import("./browser-cloud.ts")
    ]);
    await memory.withTenantDatabase(tenant.postgresUrl, async () => {
      for (const sessionId of [...unscoped].sort()) {
        const admission = await memory.browserLoginSession(orgId, sessionId, principalId);
        if (!admission || admission.phase !== "cancelled" || !admission.cancellationPending) continue;
        // The original startup must settle before we can know whether it left
        // a provider browser to stop. The cancellation fence keeps the session
        // from starting another browser while a later membership event retries.
        if (admission.startupToken !== null) continue;
        let chatSessionId = sessionId;
        let runStatus: string | null = null;
        if (sessionId.startsWith(runComputerPrefix(orgId))) {
          const runId = sessionId.slice(runComputerPrefix(orgId).length);
          const run = await memory.getAutomationDefinitionRun(orgId, runId);
          if (run?.sessionId) {
            chatSessionId = run.sessionId;
            runStatus = run.status;
          } else runStatus = "unknown";
        }
        let chatStopConfirmed = false;
        if (runStatus !== "queued" && runStatus !== "unknown") {
          chatStopConfirmed = (await requestChatStop(orgId, chatSessionId)) === "no_active_turn";
        }

        const beforeStop = await memory.browserLoginSession(orgId, sessionId, principalId);
        if (!beforeStop || beforeStop.phase !== "cancelled" || !beforeStop.cancellationPending
            || beforeStop.revision !== admission.revision || beforeStop.startupToken !== null
            || beforeStop.stoppingGeneration !== admission.stoppingGeneration) continue;
        const browser = await memory.cloudBrowser(orgId, sessionId);
        let browserStopConfirmed = browser === null;
        if (browser?.status === "stopped" && admission.stoppingGeneration === null) browserStopConfirmed = true;
        if (browser && !browserStopConfirmed) {
          if (browser.memberKey === principalId && browser.privateLogin === true
              && browser.status !== "creating" && (browser.status === "stopped" || browser.browserId !== null)) {
            const exactBeforeStop = await memory.browserLoginSession(orgId, sessionId, principalId);
            if (!exactBeforeStop || exactBeforeStop.phase !== "cancelled" || !exactBeforeStop.cancellationPending
                || exactBeforeStop.revision !== admission.revision || exactBeforeStop.startupToken !== null
                || exactBeforeStop.stoppingGeneration !== admission.stoppingGeneration) continue;
            await stopCloudBrowser(orgId, sessionId, browser).catch(() => undefined);
            const afterStop = await memory.cloudBrowser(orgId, sessionId);
            const expectedGeneration = browser.status === "stopped" ? browser.generation : browser.generation + 1;
            const afterAuthority = await memory.browserLoginSession(orgId, sessionId, principalId);
            browserStopConfirmed = afterStop !== null && afterStop.status === "stopped"
              && afterStop.browserId === browser.browserId && afterStop.generation === expectedGeneration
              && afterAuthority?.phase === "cancelled" && afterAuthority.cancellationPending
              && afterAuthority.revision === admission.revision && afterAuthority.startupToken === null
              && afterAuthority.stoppingGeneration === null;
          }
        }
        if (!chatStopConfirmed || !browserStopConfirmed) continue;
        await memory.completeBrowserLoginWorkspaceDepartureSessionCleanup(orgId, principalId, sessionId);
      }
    });
  }

  const [removals, remainingConsumers, remainingEpochConsumers] = await Promise.all([
    memory.browserLoginRemovalStatus(orgId, principalId),
    memory.browserLoginWorkspaceDepartureSessions(orgId, principalId),
    memory.browserLoginRemovalSessions(orgId, principalId)
  ]);
  if (removals.some(removal => removal.status === "pending")
      || remainingConsumers.length > 0 || remainingEpochConsumers.length > 0) return "pending";
  if (!await currentEvent()) {
    /* A member who rejoined before cleanup finished keeps their browser profile. */
    const rejoined = await memory.getTenant(orgId);
    if (rejoined !== null) {
      const { cancelMemberCloudBrowserRetirement } = await import("./browser-cloud.ts");
      await memory.withTenantDatabase(rejoined.postgresUrl, () => cancelMemberCloudBrowserRetirement(orgId, principalId));
    }
    return "stale";
  }
  /* The member's shared cloud browser and its profile go with them. */
  const departed = await memory.getTenant(orgId);
  if (departed === null) return "complete";
  const { retireMemberCloudBrowser } = await import("./browser-cloud.ts");
  const cloud = await memory.withTenantDatabase(departed.postgresUrl, () => retireMemberCloudBrowser(orgId, principalId));
  return cloud === "pending" ? "pending" : "complete";
}
