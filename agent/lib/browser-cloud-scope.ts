import { activeCloudBrowser, browserLoginSession, cloudBrowserTabs, query, recordCloudBrowserTab } from "@puffle/memory";

/**
 * Which of the browser's tabs belong to this chat, for the console pane. A
 * browser from before sharing has no tab ownership and belongs to this chat
 * alone, so the pane shows it as it always did (`scoped: false`). A chat with no
 * active browser row owns nothing: an idle sweep ends a chat's row while other
 * chats keep the shared browser running, and a pane still connected to it must
 * not show their tabs. Only the tabs the pane asks about are answered, and only
 * from this chat's own rows. While an agent waits for its owner, no VM relay
 * may be listening to record a Profile or OAuth popup. A missing requested
 * tab may join only through opener ancestry read from that same browser,
 * never from a client-supplied parent or a matching URL.
 */
export async function ownedCloudBrowserTabs(
  orgId: string,
  sessionId: string,
  requested: readonly string[],
  popupCandidates: readonly string[] = []
): Promise<{ scoped: boolean; owned: string[]; preferredTarget?: string }> {
  const browser = await activeCloudBrowser(orgId, sessionId);
  if (browser === null) return { scoped: true, owned: [] };
  if (browser.personEpoch === null) return { scoped: false, owned: [] };
  const owned = new Set(await cloudBrowserTabs(orgId, sessionId, browser.personEpoch));
  // Client hints select metadata lookups; they never establish ownership.
  const hinted = new Set(popupCandidates);
  const missing = [...new Set(requested)].filter(id => !owned.has(id) && hinted.has(id));
  // The viewer lists the shared browser's other chats too. Known ownership
  // is never transferred and does not need another provider round trip.
  const registered = await registeredBrowserTargets(orgId, missing);
  const candidates = missing.filter(id => !registered.has(id));
  if (candidates.length > 0) {
    let targets: unknown;
    try {
      const [{ cloudBrowserEndpoints }, { cookieCdp }] = await Promise.all([
        import("./browser-cloud.ts"), import("./browser-cookie-cdp.ts")
      ]);
      const endpoints = await cloudBrowserEndpoints(browser);
      if (endpoints?.cdpUrl) {
        const answer = await cookieCdp(endpoints.cdpUrl, "Target.getTargets", {}, undefined, AbortSignal.timeout(5_000));
        targets = answer?.targetInfos;
      }
    } catch { /* Unavailable metadata cannot grant access to an unowned page. */ }
    if (Array.isArray(targets) && targets.length <= 256) {
      const published = await registeredBrowserTargets(orgId, targets.flatMap(target =>
        typeof target?.targetId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(target.targetId) ? [target.targetId] : []));
      const related = new Set(owned);
      // A snapshot can list a child before its parent. Resolve only the
      // bounded closure rooted in this chat's existing ownership records.
      for (let pass = 0; pass < targets.length; pass++) {
        let added = false;
        for (const target of targets) {
          if (target?.type !== "page" || typeof target.targetId !== "string" || typeof target.openerId !== "string"
            || !/^[A-Za-z0-9_-]{1,128}$/u.test(target.targetId) || !related.has(target.openerId) || related.has(target.targetId)
            || published.has(target.targetId) && !owned.has(target.targetId)) continue;
          related.add(target.targetId); added = true;
        }
        if (!added) break;
      }
      const additions = candidates.filter(id => related.has(id));
      if (additions.length > 0) {
        const current = await activeCloudBrowser(orgId, sessionId);
        if (current?.generation !== browser.generation || current.personEpoch !== browser.personEpoch
          || current.browserId !== browser.browserId) return { scoped: true, owned: [] };
        for (const targetId of additions) {
          await recordCloudBrowserTab(orgId, sessionId, browser.personEpoch, targetId);
          owned.add(targetId);
        }
      }
    }
  }
  const ids = requested.filter(id => owned.has(id));
  const login = browser.memberKey ? await browserLoginSession(orgId, sessionId, browser.memberKey) : null;
  const preferredTarget = login?.phase === "private" && !login.cancellationPending
    && login.browserGeneration === browser.generation && login.selectedTarget !== null && ids.includes(login.selectedTarget)
    ? login.selectedTarget : undefined;
  return { scoped: true, owned: ids, ...(preferredTarget === undefined ? {} : { preferredTarget }) };
}

async function registeredBrowserTargets(orgId: string, targetIds: readonly string[]): Promise<Set<string>> {
  if (targetIds.length === 0) return new Set();
  const rows = await query<{ target_id: string }>(
    "SELECT DISTINCT target_id FROM cloud_browser_tabs WHERE org_id=$1 AND target_id=ANY($2::text[])", [orgId, targetIds]);
  return new Set(rows.map(row => row.target_id));
}
