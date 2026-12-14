import { cloudBrowserTabs, recordCloudBrowserTab, recordSessionOwner, sessionComputerOwner, type AutomationDefinitionRun } from "@puffle/memory";
import { automationDefinitionPrincipal } from "../automations/session.ts";
import { directAutomationComputerSessionId, sessionComputerIdentity } from "./sandbox-scope.ts";
import { openSavedBrowserForOwner, browserTaskAccountContextCurrent, withSavedBrowserLease } from "./browser-saved-logins.ts";
import { setTimeout as delay } from "node:timers/promises";
import { cookieCdp } from "./browser-cookie-cdp.ts";
import { isCloudBrowserStartPage } from "./browser-cloud-start-page.ts";
import { withBilledBrowser } from "./direct-computer-billing.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";

type RecoveryRun = Pick<AutomationDefinitionRun, "orgId" | "runId" | "automationId" | "definition" | "occurrence" | "leaseToken"
  | "createdAt" | "resultRepairAttempts" | "resultRepairReason" | "resultRepairMessage" | "resultRepairState">;

export class AutomationBrowserAccountRequiredError extends Error {
  readonly code = "browser_account_verification_required";
  constructor() {
    super("Puffle couldn’t confirm the account for this task. Open the browser and check that the right account is signed in.");
  }
}

/** Open only the runtime-recorded website in this recovery's own tab. The
 * owner's profile is reused; other chats' tabs and their private forms stay private. */
export async function prepareAutomationBrowserTask(run: RecoveryRun): Promise<string | undefined> {
  if (run.occurrence.source !== "browser-recovery") return;
  const website = new URL((run.occurrence.payload as { website: string }).website);
  if (website.protocol !== "https:" || website.origin !== website.href.replace(/\/$/u, "") || website.username || website.password) {
    throw new Error("The original website could not be verified.");
  }
  const sessionId = directAutomationComputerSessionId(run.orgId, run.runId);
  const principal = automationDefinitionPrincipal(run);
  await recordSessionOwner(sessionId, run.orgId, principal.principalId);
  const owner = await sessionComputerOwner(sessionId);
  if (owner?.tenantId !== run.orgId) throw new Error("The browser owner could not be verified.");
  const scope = { orgId: run.orgId, sessionId, principalId: `clerk:${run.definition.owner.principalId.replace(/^clerk:/u, "")}`,
    automationPrincipal: principal };
  return withBilledBrowser(sessionComputerIdentity(run.orgId, sessionId, owner.generation), () => withTenantBillingScope(run.orgId, async () => {
    const opened = await openSavedBrowserForOwner(scope);
    const epoch = opened.browser.personEpoch;
    if (epoch === null || !opened.endpoints.cdpUrl) throw new Error("The browser is unavailable.");
    const cdpUrl = opened.endpoints.cdpUrl;
    const signal = AbortSignal.timeout(15_000);
    return withSavedBrowserLease(scope, async () => {
      const owned = new Set(await cloudBrowserTabs(run.orgId, sessionId, epoch));
      const pages = await cookieCdp(cdpUrl, "Target.getTargets", undefined, undefined, signal);
      if (!Array.isArray(pages?.targetInfos)) throw new Error("The recovery browser page is unavailable.");
      const ownPages = (pages.targetInfos as Array<{ targetId: string; url: string; type: string }>)
        .filter(page => page.type === "page" && owned.has(page.targetId));
      let target = ownPages[0];
      if (!target) {
        // Start-page setup is optional. Recovery needs a durable tab of its own.
        const created = await cookieCdp(cdpUrl, "Target.createTarget", { url: "about:blank", background: true }, undefined, signal);
        if (typeof created?.targetId !== "string") throw new Error("The recovery browser page is unavailable.");
        await recordCloudBrowserTab(run.orgId, sessionId, epoch, created.targetId);
        target = { targetId: created.targetId, url: "about:blank", type: "page" };
      }
      // Cloud Chrome can stall screenshot capture while the page is hidden.
      // Show only this recovery's recorded tab, never another chat's page.
      await cookieCdp(cdpUrl, "Target.activateTarget", { targetId: target.targetId }, undefined, signal);
      if (!ownPages.some(page => !isCloudBrowserStartPage(page.url))) {
        await cookieCdp(cdpUrl, "Page.navigate", { url: website.origin }, undefined, signal, target.targetId);
      }
      const source = (run.occurrence.payload as { sourceSessionId: string }).sourceSessionId;
      const binding = (run.occurrence.payload as { accountBinding: string }).accountBinding;
      let readError: Error | null = null;
      let contextVerified = false;
      do {
        try {
          contextVerified = await browserTaskAccountContextCurrent(scope, source, binding, "continue");
          if (contextVerified) break;
          readError = null;
        } catch (cause) {
          readError = cause instanceof Error ? cause : new Error("The browser account check is unavailable.");
        }
        if (signal.aborted) break;
        await delay(500);
      } while (!signal.aborted);
      if (!contextVerified) {
        if (readError) throw readError;
        throw new AutomationBrowserAccountRequiredError();
      }
      return target.targetId;
    });
  }));
}
