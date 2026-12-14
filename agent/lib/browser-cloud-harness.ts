import { browserLoginSession, clearCloudBrowserTabRestartNotice, cloudBrowserTabs, recordCloudBrowserAnnounced, recordCloudBrowserResumeUrl, type CloudBrowser } from "@puffle/memory";
import { BROWSER_HARNESS_PROVISION_ENVIRONMENT as HARNESS_ENV } from "./browser-harness-manifest.mjs";
import { ensureBrowserHarness, ensureBrowserHarnessInstalled, type BrowserHarnessProvisionComputer } from "./browser-harness-provision";
import { cloudBrowserEnabled, cloudBrowserEndpoints, cloudBrowserTabFilter, ensureCloudBrowser } from "./browser-cloud";
import { passwordFieldHoldsValue } from "./browser-password-guard";
import { withBilledBrowser, withBilledComputer } from "./direct-computer-billing";
import type { attachSessionComputer } from "./computer";
import type { SessionComputerIdentity } from "./sandbox-scope";
import { withTenantBillingScope } from "./tenant-billing";
import { openCloudBrowserRelay, type CloudBrowserRelay } from "./browser-cloud-relay";
import { browserEvent, browserStep, browserSwallowed } from "./browser-trace.ts";
import { BrowserRecoveryRequired, CloudBrowserUnresponsiveError, isCloudBrowserUnresponsive, relayFailureSuspectingBrowser } from "./browser-cloud-unresponsive.ts";
import { CLOUD_BROWSER_START_URL } from "./browser-cloud-home.ts";
import { isCloudBrowserStartPage } from "./browser-cloud-start-page.ts";
import { BrowserScriptSyntaxError } from "./browser-script-syntax.ts";

const PROVISION_ATTEMPTS = 2;
type PreparedCloudBrowser = Awaited<ReturnType<typeof ensureCloudBrowser>>;

/** Starts the chat's place in the member's cloud browser before acquiring its script sandbox, without a desktop. */
export async function withBrowserComputer<T>(
  identity: SessionComputerIdentity,
  memberKey: string,
  work: (computer: Awaited<ReturnType<typeof attachSessionComputer>>, browser?: PreparedCloudBrowser) => Promise<T>,
  options: { memberCountry?: string | null; signal?: AbortSignal } = {}
): Promise<T> {
  options.signal?.throwIfAborted();
  if (!cloudBrowserEnabled()) return withBilledComputer(identity, computer => work(computer));
  return withBilledBrowser(identity, async () => {
    options.signal?.throwIfAborted();
    const browser = await withTenantBillingScope(identity.orgId, () =>
      ensureCloudBrowser(identity.orgId, identity.sessionId, memberKey, options.memberCountry)
    );
    options.signal?.throwIfAborted();
    const attaching = performance.now();
    return withBilledComputer(identity, computer => {
      // The script VM is attached once the callback runs; the time before it is acquisition and billing.
      browserEvent("computer.attached", { attach_ms: Math.round(performance.now() - attaching), desktop: false });
      return work(computer, browser);
    }, { desktop: false });
  });
}

/*
 * Each script call starts a new harness daemon, and the relay shows it only the
 * chat's own tabs. A chat can own several, so the tab a call ended on is kept
 * on the session VM as a non-secret target id, and the next call returns to it.
 */
export function restoreCloudBrowserTab(accountTargetId?: string, handoff?: { targetId: string; key: string }): string {
  return `
import os
from pathlib import Path
from browser_harness.helpers import _send
account_target = ${accountTargetId === undefined ? "None" : JSON.stringify(accountTargetId)}
account_handoff = ${handoff === undefined ? "None" : JSON.stringify(handoff)}
handoff_path = Path(os.environ["BH_HOME"]) / "cloud-account-handoff"
if account_handoff and not account_target:
    try:
        handed_off = handoff_path.read_text().strip() == account_handoff["key"]
    except OSError:
        handed_off = False
    # A released handoff is a preferred tab, not an account assertion. Tab
    # repair may have removed it without replacing the browser generation.
    # Keep explicit account inspections strict below, but let ordinary work
    # restore its surviving owned tab and require fresh account verification.
    if not handed_off and account_handoff["targetId"] in [tab["targetId"] for tab in list_tabs()]:
        account_target = account_handoff["targetId"]
target = None
if account_target:
    if account_target not in [tab["targetId"] for tab in list_tabs()]:
        raise RuntimeError("The recovery account page is unavailable.")
    target = account_target
else:
    try:
        target = (Path(os.environ["BH_HOME"]) / "cloud-tab").read_text().strip()
        if target not in [tab["targetId"] for tab in list_tabs()]:
            target = None
    except (OSError, KeyError):
        target = None
if target:
    # switch_tab updates both page titles with JS. Restoration must not wait
    # for either renderer before binding the already verified owned target.
    session = cdp("Target.attachToTarget", targetId=target, flatten=True)["sessionId"]
    _send({"meta": "set_session", "session_id": session, "target_id": target})
    if account_handoff and account_target == account_handoff["targetId"]:
        (Path(os.environ["BH_HOME"]) / "cloud-tab").write_text(target)
        handoff_path.write_text(account_handoff["key"])
`;
}
export const SAVE_CLOUD_BROWSER_TAB = `
import os, json
from pathlib import Path
tab = current_tab()
(Path(os.environ["BH_HOME"]) / "cloud-tab").write_text(tab["targetId"])
print(json.dumps({"targetId": tab.get("targetId"), "url": tab.get("url", "")}))
`;

async function saveCloudBrowserTab(computer: BrowserHarnessProvisionComputer, relay: CloudBrowserRelay): Promise<string> {
  const path = `${relay.environment.BH_TMP_DIR}/save.py`;
  await computer.files.uploadFile(Buffer.from(SAVE_CLOUD_BROWSER_TAB), path);
  const result = await computer.shell.executeCommand(
    `/opt/puffle/browser-harness/.venv/bin/browser-harness <${path}`,
    // Allow daemon verification, scoped target reads and interpreter startup.
    undefined, { ...relay.environment, BH_REQUIRE_EXISTING_DAEMON: "1" }, 15
  );
  if (result.exitCode !== 0) {
    const detail = `${result.result ?? ""}\n${result.artifacts?.stderr ?? ""}`.slice(-4096);
    const errorKind = detail.includes("required daemon") ? "daemon_check_failed"
      : /_IPCResponseTimeout|TimeoutError/u.test(detail) ? "ipc_timeout" : "script_failed";
    browserEvent("harness.tab_state_failed", { script: "save", exit_code: result.exitCode, error_kind: errorKind });
    throw new Error("Cloud browser tab could not be saved.");
  }
  return (result.result ?? result.artifacts?.stdout ?? "").slice(0, 4096);
}

export function savedTabUrl(stdout: string): string | null {
  const line = stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(line) as { url?: unknown };
    return typeof parsed.url === "string" && parsed.url.length > 0 ? parsed.url : null;
  } catch {
    return null;
  }
}

export interface CloudBrowserTabObservation {
  readonly targetId: string;
  readonly origin: string;
}

/** Only the identity needed for account confirmation, without URL paths or query values. */
export function savedTabObservation(stdout: string): CloudBrowserTabObservation | null {
  try {
    const tab = JSON.parse(stdout.trim().split("\n").pop() ?? "");
    if (typeof tab.targetId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/u.test(tab.targetId)
      || typeof tab.url !== "string") return null;
    const url = new URL(tab.url);
    return ["https:", "http:"].includes(url.protocol) ? { targetId: tab.targetId, origin: url.origin } : null;
  } catch { return null; }
}

/** The VM only receives a per-call loopback endpoint, never the provider's CDP credential. */
export function cloudHarnessEnvironment(relay: { port: number; directory: string }): Record<string, string> {
  const { BU_CDP_URL: _localEndpoint, ...rest } = HARNESS_ENV;
  return {
    ...rest,
    BH_OPEN_LIVE_URL: "0",
    BU_CDP_WS: `ws://127.0.0.1:${relay.port}/browser`,
    BU_NAME: "default",
    BH_RUNTIME_DIR: `${relay.directory}/ipc`,
    BH_TMP_DIR: `${relay.directory}/tmp`,
    BH_REQUIRE_EXISTING_DAEMON: "1",
    BH_DOMAIN_SKILLS: "0"
  };
}

/**
 * The chat's browser is not the one its last browser tool result described: another
 * chat replaced the shared browser, it was stopped while idle, or it reached its time
 * limit. The chat's earlier tabs and page state are gone. A chat that never had a
 * result has nothing to compare, so its first browser is not a change.
 */
export function browserChangedSinceLastResult(browser: CloudBrowser): boolean {
  return browser.announcedBrowserId !== null && browser.browserId !== null && browser.announcedBrowserId !== browser.browserId;
}

/** What a check after a timed out script found and did. Empty when everything answered. */
export interface CloudBrowserTimeoutRecovery {
  /** The browser failed the check twice and was replaced. */
  readonly replacedUnresponsive?: true;
  /** The browser answered, this chat's tab did not, and only that tab was replaced. */
  readonly tabRestarted?: true;
  /** The origin and path of the page that tab was on, when the browser could say. */
  readonly frozenPage?: string;
  /** The browser failed the check twice and no replacement could be finished. */
  readonly unresponsive?: true;
}

/**
 * Binds an isolated VM harness daemon to the runtime's temporary credential-free
 * relay. The relay filters every frame to the chat's own tabs. A harness that
 * cannot start closes only its own relay: the browser is shared with the
 * person's other chats and is never stopped from here.
 *
 * The one exception is a failure that may mean the browser or the chat's tab
 * stopped answering: a relay failure on the provider side, a harness that could
 * not start on a ready relay, or (through `afterScriptTimeout`) a script that
 * timed out. The caller then asks `ensureCloudBrowser` to check the browser
 * before it reuses it. The lifecycle observes it twice and replaces only what
 * fails both times, so this file still never stops a browser or closes a tab.
 */
export async function ensureCloudHarness(
  computer: BrowserHarnessProvisionComputer,
  orgId: string,
  sessionId: string,
  memberKey: string,
  options: { memberCountry?: string | null; signal?: AbortSignal; preparedBrowser?: PreparedCloudBrowser; accountTargetId?: string; script?: string } = {}
): Promise<CloudBrowserRelay & {
  browser: CloudBrowser;
  replacedUnresponsive?: true;
  tabRestarted?: true;
  frozenPage?: string;
  /** The chat's browser changed since its last result, for a reason this call's own check did not cause. */
  browserChanged?: true;
  /**
   * Records the browser this call's result describes, once the tool returns that result. The next call's
   * `browserChanged` compares against it, so a notice stays pending until a result carries it. Never throws.
   */
  announceDelivered(): Promise<void>;
  passwordFieldFilled(signal?: AbortSignal): Promise<boolean>;
  /** The owned tab read by close(), so the model need not request its identity again. */
  lastTab(): CloudBrowserTabObservation | null;
  /** Asks the lifecycle whether a script that timed out left the browser or the chat's tab frozen. Never reruns the script. */
  afterScriptTimeout(): Promise<CloudBrowserTimeoutRecovery>;
}> {
  const { memberCountry = null, signal } = options;
  /* The browser and relay reason of the last attempt, when the provider side failed. */
  let doubt: { generation: number; relayReason: string } | undefined;
  let replacedUnresponsive = false;
  let tabRestarted = false;
  let frozenPage: string | undefined;
  /* The relay filter of the attempt that started, which knows the last page the script opened. */
  let activeFilter: { lastOpenedPage(): string | undefined } | undefined;
  for (let attempt = 0; attempt < PROVISION_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) { browserEvent("harness.cloud_aborted", { attempt }); break; }
    const prepared = attempt === 0 && options.preparedBrowser !== undefined
      ? options.preparedBrowser
      : await ensureCloudBrowser(orgId, sessionId, memberKey, memberCountry, undefined, undefined,
        doubt === undefined ? undefined : { verifyResponsive: { trigger: "harness", ...doubt, ...(signal === undefined ? {} : { signal }) } });
    const { browser, endpoints } = prepared;
    if (prepared.recovery?.state === "needed") throw new BrowserRecoveryRequired(prepared.recovery);
    if (prepared.replacedUnresponsive === true) replacedUnresponsive = true;
    if (prepared.tabRestarted === true) tabRestarted = true;
    if (prepared.frozenPage !== undefined) frozenPage = prepared.frozenPage;
    let relay: CloudBrowserRelay | undefined;
    try {
      relay = await browserStep("harness.cloud_attempt", async () => {
        if (endpoints.cdpUrl === null) throw new Error("Missing cloud browser endpoint.");
        await browserStep("harness.install", () => ensureBrowserHarnessInstalled(computer, options.script));
        const filter = await browserStep("relay.tab_filter", () => cloudBrowserTabFilter(browser));
        activeFilter = filter;
        return openCloudBrowserRelay(computer, endpoints.cdpUrl, cloudHarnessEnvironment, filter, signal);
      }, { attempt, generation: browser.generation, provider_browser_id: browser.browserId });
      const { BH_REQUIRE_EXISTING_DAEMON: _requireExisting, ...daemonEnvironment } = relay.environment;
      const login = options.accountTargetId === undefined
        ? await withTenantBillingScope(orgId, () => browserLoginSession(orgId, sessionId, memberKey)) : null;
      // Private entry opens its own tab, while the VM still remembers the old
      // task tab. Hand it over once per revision, then retain the model's later
      // explicit tab choices. The relay independently verifies tab ownership.
      const handoff = login?.phase === "verifying" && login.browserGeneration === browser.generation
        && !login.cancellationPending && !login.operationPending && !login.startupToken
        && login.stoppingGeneration == null && login.selectedTarget && login.resumeRevision !== undefined
        ? { targetId: login.selectedTarget, key: JSON.stringify([browser.generation, login.resumeRevision, login.selectedTarget]) }
        : undefined;
      // A single remote interpreter verifies the daemon and restores its owned
      // target. Keep a fresh scoped relay and the normal health observations.
      await browserStep("harness.daemon", () => ensureBrowserHarness(computer, {
        environment: daemonEnvironment, prepareScript: restoreCloudBrowserTab(options.accountTargetId, handoff)
      }), { attempt, restores_tab: true });
      const activeRelay = relay;
      /* The browser the result of this call will describe. A replacement made after a timed out script replaces it. */
      let described: CloudBrowser = browser;
      /* A call that replaced the browser itself reports that instead. */
      const browserChanged = !replacedUnresponsive && browserChangedSinceLastResult(browser);
      /* A tab the pane restarted since the model's last result, on the browser this call runs on. A restart
         or replacement this call reports covers it. It stays pending until a result carrying it is delivered. */
      let paneNotice = browser.tabRestartNotice?.generation === browser.generation ? browser.tabRestartNotice : null;
      let lastTab: CloudBrowserTabObservation | null = null;
      const paneTabRestart = paneNotice !== null && !tabRestarted && !replacedUnresponsive && !browserChanged;
      const reportedPage = frozenPage ?? (paneTabRestart ? paneNotice?.page : undefined);
      return {
        browser,
        lastTab: () => lastTab,
        ...(replacedUnresponsive ? { replacedUnresponsive: true as const } : {}),
        ...(tabRestarted || paneTabRestart ? { tabRestarted: true as const } : {}),
        ...(reportedPage === undefined ? {} : { frozenPage: reportedPage }),
        ...(browserChanged ? { browserChanged: true as const } : {}),
        announceDelivered: async () => {
          const notice = paneNotice;
          if (notice !== null) {
            await withTenantBillingScope(orgId, () => clearCloudBrowserTabRestartNotice(orgId, sessionId, notice.id))
              .then(() => { paneNotice = null; })
              .catch(browserSwallowed("harness.tab_restart_notice", undefined));
          }
          const shown = described;
          if (shown.browserId === null || shown.announcedBrowserId === shown.browserId) return;
          await withTenantBillingScope(orgId, () => recordCloudBrowserAnnounced(orgId, sessionId, shown.browserId!))
            .then(() => { described = { ...shown, announcedBrowserId: shown.browserId }; })
            .catch(browserSwallowed("harness.announce_browser", undefined));
        },
        afterScriptTimeout: async (): Promise<CloudBrowserTimeoutRecovery> => {
          try {
            const checked = await withTenantBillingScope(orgId, () => ensureCloudBrowser(orgId, sessionId, memberKey, memberCountry, undefined, undefined,
              { verifyResponsive: { trigger: "script_timeout", generation: browser.generation, relayReason: "call_timeout",
                ...(activeFilter?.lastOpenedPage() === undefined ? {} : { openedPage: activeFilter.lastOpenedPage() }),
                ...(signal === undefined ? {} : { signal }) } }));
            if (checked.recovery?.state === "needed") return { unresponsive: true };
            if (checked.replacedUnresponsive === true) described = checked.browser;
            return { ...(checked.replacedUnresponsive === true ? { replacedUnresponsive: true as const } : {}),
              ...(checked.tabRestarted === true ? { tabRestarted: true as const } : {}),
              ...(checked.frozenPage === undefined ? {} : { frozenPage: checked.frozenPage }) };
          } catch (cause) {
            if (isCloudBrowserUnresponsive(cause)) return { unresponsive: true };
            /* The script's own result is still the answer, so a failed check only goes to the trace. */
            return browserSwallowed("harness.timeout_check", {} as CloudBrowserTimeoutRecovery)(cause);
          }
        },
        environment: { ...relay.environment, BH_REQUIRE_EXISTING_DAEMON: "1" },
        /* A password field a script could read blocks the script. The check looks
           at this chat's own tabs, and a browser that cannot answer counts as filled. */
        passwordFieldFilled: async (checkSignal?: AbortSignal) => {
          const blocked = (reason: string) => { browserEvent("password_guard.blocked", { reason }); return true; };
          const { personEpoch } = browser;
          // Three independent reads, checked in the same order once all answer.
          const [endpoints, tabs, login] = await Promise.all([
            withTenantBillingScope(orgId, () => cloudBrowserEndpoints(browser)).catch(browserSwallowed("cloud.endpoints", null)),
            personEpoch === null ? null
              : withTenantBillingScope(orgId, () => cloudBrowserTabs(orgId, sessionId, personEpoch)).catch(browserSwallowed("cloud.tabs_read", null)),
            withTenantBillingScope(orgId, () => browserLoginSession(orgId, sessionId, memberKey)).catch(browserSwallowed("login.session_read", undefined))
          ]);
          const cdpUrl = endpoints?.cdpUrl;
          if (cdpUrl == null || personEpoch === null) return blocked(cdpUrl == null ? "endpoint_unavailable" : "no_person_epoch");
          if (tabs === null) return blocked("tabs_unreadable");
          if (login === undefined) return blocked("login_unreadable");
          const privateSignIn = login !== null && ["private", "verifying", "checking"].includes(login.phase);
          if (privateSignIn && login.browserGeneration !== browser.generation) return blocked("sign_in_on_other_browser_generation");
          return passwordFieldHoldsValue(cdpUrl, tabs, checkSignal, { privateSignIn });
        },
        close: async () => {
          try {
            if (!signal?.aborted) {
              const saved = await saveCloudBrowserTab(computer, activeRelay);
              lastTab = savedTabObservation(saved);
              const pageUrl = savedTabUrl(saved);
              if (pageUrl !== null) {
                const resumeUrl = isCloudBrowserStartPage(pageUrl) ? CLOUD_BROWSER_START_URL : pageUrl;
                await withTenantBillingScope(orgId, () => recordCloudBrowserResumeUrl(orgId, sessionId, resumeUrl, browser.generation, CLOUD_BROWSER_START_URL))
                  .catch(browserSwallowed("harness.save_resume_url", undefined));
              }
            }
          } catch (cause) {
            /* A disconnected browser may no longer report a current tab. */
            browserSwallowed("harness.save_tab", undefined)(cause);
          }
          finally {
            await activeRelay.close();
          }
        }
      };
    } catch (cause) {
      if (cause instanceof BrowserScriptSyntaxError) throw cause;
      // The failing step and its error are already in the trace; the next attempt starts fresh.
      browserEvent("harness.cloud_attempt_failed", { attempt, attempts: PROVISION_ATTEMPTS,
        error_name: cause instanceof Error ? cause.name : typeof cause, error_message: cause instanceof Error ? cause.message : String(cause) });
      await relay?.close();
      /* A relay that became ready and then failed to start the harness reached the browser's process but
         not a working tab, so the check asks about the tab. Failures before that point are only
         suspect when the relay says the provider side failed. */
      const suspect = relayFailureSuspectingBrowser(cause);
      doubt = suspect !== null ? { generation: browser.generation, relayReason: suspect.reason }
        : relay !== undefined ? { generation: browser.generation, relayReason: "harness_not_ready" } : undefined;
    }
  }
  /* A call that replaced a frozen browser and still cannot start a harness reports the freeze, not a generic failure. */
  throw replacedUnresponsive ? new CloudBrowserUnresponsiveError() : new Error("Cloud browser harness is unavailable.");
}
