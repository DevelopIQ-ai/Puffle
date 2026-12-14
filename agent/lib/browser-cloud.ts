import {
  abandonedCloudPersonBrowsers,
  abortCloudPersonBrowserStop,
  activeCloudBrowser,
  beginCloudPersonBrowserStop,
  claimBrowserLoginOperation,
  claimCloudBrowserProfile,
  claimCloudBrowserRecoveryReopen,
  clearCloudBrowserProfileDeparting,
  clearCloudBrowserResumeUrls,
  recordCloudBrowserTabRestartNotice,
  clearCloudBrowserTabs,
  cloudBrowserTabs,
  cloudBrowserResumeUrlFor,
  markCloudBrowserResumed,
  recordCloudBrowserResumeFailure,
  recordCloudBrowserResumeUrl,
  claimCloudBrowserProvision,
  claimIdleCloudBrowserStop,
  cloudBrowser,
  browserLoginSession,
  browserLoginOperationCurrent,
  cloudBrowserProfile,
  cloudPersonBrowser,
  completeCloudBrowserProfile,
  completeCloudBrowserProvision,
  completeCloudPersonBrowser,
  failCloudBrowserProfile,
  failCloudBrowserProvision,
  failCloudPersonBrowser,
  fenceBrowserLoginGeneration,
  finishCloudPersonBrowserStop,
  idleCloudBrowsers,
  markCloudBrowserProfileDeparting,
  markCloudBrowserProfileSettled,
  markCloudBrowserProfileStopped,
  markCloudBrowserStopped,
  markCloudPersonBrowserGone,
  privateCloudBrowsersForMember,
  recordCloudBrowserMark,
  recordCloudBrowserTab,
  removeDepartedCloudBrowserProfile,
  removeCloudBrowserTab,
  retireCloudBrowserTabs,
  retiredCloudBrowserTabs,
  recordCloudBrowserProvisionAllocation,
  recordCloudPersonBrowserAllocation,
  releaseBrowserLoginOperation,
  releaseIdleCloudBrowserStop,
  resetLegacyCloudBrowserProfile,
  touchCloudBrowser,
  trackCloudBrowserRecording,
  type CloudBrowser,
  type CloudBrowserClaimBusy,
  type CloudBrowserProfileClaim,
  type CloudBrowserMark
} from "@puffle/memory";
import { cloudBrowserClient, type AccountCreditsResult, type CloudBrowserClient, type CloudFailure, type InspectBrowserResult } from "./browser-cloud-client";
import { AsyncLocalStorage } from "node:async_hooks";
import { CLOUD_BROWSER_START_URL, closeCloudBrowserTabs, navigateCloudBrowserTab, openCloudBrowserHome, openCloudBrowserTab } from "./browser-cloud-home.ts";
import { timeBrowserStartup, type BrowserStartupStages, type BrowserImageTiming } from "./browser-startup-timing.ts";
import { clearBrowserEgressReason, noteBrowserEgressReason } from "./browser-egress.ts";
import { BrowserGenerationFenced } from "./browser-saved-logins.ts";
import { CloudTabFilter, webPage } from "./browser-cloud-tabs.ts";
import { cookieCdp } from "./browser-cookie-cdp.ts";
import { CloudBrowserUnresponsiveError, type BrowserRecovery } from "./browser-cloud-unresponsive.ts";
import { captureCloudBrowserReplaced, type CloudBrowserReplacedReason } from "./browser-cloud-telemetry.ts";
import { browserEvent, browserMemberRoute, browserStep, browserSwallowed, withBrowserTrace } from "./browser-trace.ts";

/** Minutes of provider lifetime a stored browser may keep before it is replaced. */
const CLOUD_BROWSER_REFRESH_WINDOW_MS = 2 * 60_000;
/** How long a losing concurrent provisioner waits on the winner's browser. */
const CLOUD_BROWSER_CLAIM_WAIT_MS = 45_000;

/** Tests shorten the wait. A deployment has no reason to, so it can only go down. */
function cloudBrowserClaimWaitMs(): number {
  const raw = Number(process.env.PUFFLE_BROWSER_CLOUD_CLAIM_WAIT_MS ?? CLOUD_BROWSER_CLAIM_WAIT_MS);
  return Number.isFinite(raw) ? Math.max(0, Math.min(CLOUD_BROWSER_CLAIM_WAIT_MS, Math.floor(raw))) : CLOUD_BROWSER_CLAIM_WAIT_MS;
}
const CLOUD_BROWSER_CLAIM_POLL_MS = 1_000;
const CLOUD_BROWSER_DEADLINE_MS = 20_000;
/** One command on a fresh socket decides whether the browser, or one of the chat's tabs, still answers. A healthy one replies in well under a second. */
const CLOUD_BROWSER_PROBE_TIMEOUT_MS = 5_000;
/**
 * The pause between the two observations that must both fail before a tab is
 * closed or a browser is replaced. A freeze that clears by itself was seen
 * lasting about 20 s (a game tab on 2026-10-26, 10:52:43 to 10:53:15, after
 * which five calls succeeded). A harness attempt already waited 10 s for its
 * tab setup before this check starts, so a second look 10 s later acts only on a
 * failure that outlasts that freeze. A pane check of this chat's own tabs stays
 * under 30 s. Agent recovery, and any check that would replace the shared
 * browser, uses a 30 s pause, allowing up to 50 s for busy renderers.
 */
const CLOUD_BROWSER_RECHECK_MS = 10_000;

/** Tests shorten the pause. A deployment has no reason to. Exported for tests. */
export function cloudBrowserRecheckMs(trigger: CloudBrowserResponsivenessCheck["trigger"], failed: "browser_hung" | "tab_hung"): number {
  // Unattended agent recovery gives busy renderers more time before discarding
  // them. A browser replacement stops every chat on it, so it always gets the
  // longer pause. Only the pane's check of this chat's own tabs is shorter.
  const grace = trigger === "pane" && failed === "tab_hung" ? CLOUD_BROWSER_RECHECK_MS : 30_000;
  const raw = Number(process.env.PUFFLE_BROWSER_CLOUD_RECHECK_MS ?? grace);
  return Number.isFinite(raw) ? Math.max(0, Math.min(grace, Math.floor(raw))) : grace;
}
/** How often a waiting start asks the provider whether a stop's profile save landed. */
const CLOUD_BROWSER_PROFILE_SETTLE_POLL_MS = 2_000;
/** A start that keeps losing the claim to a profile change gives up after this many tries. */
const CLOUD_BROWSER_PROFILE_CLAIM_ATTEMPTS = 4;
/* Chrome's window chrome consumes part of the screen height. Keep the page
   roughly 16:10 and small enough to read when fitted beside the chat. */
const CLOUD_BROWSER_SCREEN_WIDTH = 1024;
const CLOUD_BROWSER_SCREEN_HEIGHT = 900;

export function cloudBrowserConfigured(): boolean {
  return typeof process.env.PUFFLE_BROWSER_USE_CLOUD_API_KEY === "string"
    && process.env.PUFFLE_BROWSER_USE_CLOUD_API_KEY.length > 0;
}

/** The session-VM Chrome stays the default; the remote browser is opt-in per deployment. */
export function cloudBrowserEnabled(): boolean {
  return process.env.PUFFLE_BROWSER_BACKEND === "cloud" && cloudBrowserConfigured();
}

function cloudBrowserSecret(): string {
  const secret = process.env.PUFFLE_BROWSER_USE_CLOUD_API_KEY;
  if (secret === undefined || secret.length === 0) throw new Error("PUFFLE_BROWSER_USE_CLOUD_API_KEY is required for the cloud browser backend");
  return secret;
}

/* The provider lifetime is only a backstop: the idle sweep retires a browser
   that no call has touched, so an active task keeps its tabs up to the cap. */
function cloudBrowserTimeoutMinutes(): number {
  const raw = Number(process.env.PUFFLE_BROWSER_CLOUD_TIMEOUT_MINUTES ?? "240");
  if (!Number.isFinite(raw)) return 240;
  return Math.max(1, Math.min(240, Math.floor(raw)));
}

/** A browser no call has touched for this long is stopped and reaped. The
   floor stays above a script's wall-clock cap so a sweep cannot cut a call
   that is still executing. */
function cloudBrowserIdleMinutes(): number {
  const raw = Number(process.env.PUFFLE_BROWSER_CLOUD_IDLE_TIMEOUT_MINUTES ?? "20");
  if (!Number.isFinite(raw)) return 20;
  return Math.max(5, Math.min(240, Math.floor(raw)));
}

/** How long after a stop the profile's save may still be pending. The wait ends
   early once the provider's `updatedAt` passes the stop, and ends at this
   deadline when a stop changed nothing. */
function cloudProfileSettleWaitMs(): number {
  const raw = Number(process.env.PUFFLE_BROWSER_CLOUD_PROFILE_SETTLE_MS ?? "90000");
  if (!Number.isFinite(raw)) return 90_000;
  return Math.max(0, Math.min(5 * 60_000, Math.floor(raw)));
}

/* An explicit deployment setting pins the egress country for every member
   (or disables the proxy with "none"/"off"); unset, the browser exits
   through a residential proxy near the member when their geography is
   known, or the provider's US default when it is not. */
function cloudBrowserProxyCountry(memberCountry: string | null | undefined): string | null {
  const configured = process.env.PUFFLE_BROWSER_CLOUD_PROXY_COUNTRY;
  if (configured !== undefined) {
    const value = configured.trim().toLowerCase();
    return value === "none" || value === "off" || value === "" ? null : value;
  }
  return typeof memberCountry === "string" && /^[a-z]{2}$/.test(memberCountry) ? memberCountry : "us";
}

let defaultClient: CloudBrowserClient | undefined;
function client(): CloudBrowserClient {
  defaultClient ??= cloudBrowserClient();
  return defaultClient;
}

export function cloudBrowserStartLeaseSeconds(): number {
  const waits = 2 * (cloudBrowserClaimWaitMs() + cloudProfileSettleWaitMs());
  return Math.min(900, Math.ceil((waits + 2 * CLOUD_BROWSER_DEADLINE_MS + 45_000) / 1000) + 30);
}

function deadline(): number {
  return Date.now() + CLOUD_BROWSER_DEADLINE_MS;
}

function expiringSoon(browser: CloudBrowser): boolean {
  if (browser.providerTimeoutAt === null) return false;
  return browser.providerTimeoutAt.getTime() - Date.now() <= CLOUD_BROWSER_REFRESH_WINDOW_MS;
}

function failureMessage(failure: CloudFailure): string {
  switch (failure.code) {
    case "provider_insufficient_credits": return "The cloud browser provider has no usable credit on this deployment's account.";
    case "provider_rate_limited": return "The cloud browser provider is rate limited right now.";
    case "provider_rejected": return "The cloud browser provider rejected this deployment's request.";
    case "provider_not_found": return "The cloud browser provider no longer has the saved profile.";
    case "provider_invalid_response": return "The cloud browser provider returned an unusable response.";
    default: return "The cloud browser provider is unavailable right now.";
  }
}

class CloudBrowserProviderError extends Error {
  readonly code = "browser_unavailable";
  readonly retryable: boolean;
  constructor(failure: CloudFailure) {
    super(failureMessage(failure));
    this.name = "CloudBrowserProviderError";
    this.retryable = failure.retryable;
  }
}

export interface CloudBrowserEndpoints {
  readonly cdpUrl: string | null;
  readonly liveUrl: string | null;
}

type EndpointLookup =
  | { readonly endpoints: CloudBrowserEndpoints }
  | { readonly gone: "provider_stopped" | "provider_not_found" | "endpoint_missing" };

const openingEndpointReads = new AsyncLocalStorage<{ live: boolean; reads: Map<string, Promise<EndpointLookup>> }>();

/** One opening call may reuse its confirmed provider address while reading
 * that same page. Owner, profile and generation checks still run at each use.
 * Signed endpoints are discarded when the call finishes, never persisted. */
export function withCloudBrowserOpening<T>(work: () => Promise<T>): Promise<T> {
  const scope = { live: true, reads: new Map<string, Promise<EndpointLookup>>() };
  return openingEndpointReads.run(scope, async () => {
    try { return await work(); }
    finally { scope.live = false; scope.reads.clear(); }
  });
}

function lookupCloudBrowserEndpoints(orgId: string, sessionId: string, browserId: string | null): Promise<EndpointLookup> {
  const scope = openingEndpointReads.getStore();
  const key = JSON.stringify([orgId, sessionId, browserId]);
  const previous = scope?.live ? scope.reads.get(key) : undefined;
  if (previous) return previous;
  const lookup = browserStep("cloud.endpoints", () => lookupCloudBrowserEndpointsUntraced(orgId, sessionId, browserId), found => ({
    provider_browser_id: browserId,
    result: found === undefined ? undefined : "gone" in found ? found.gone : found.endpoints.cdpUrl === null ? "no_cdp_url" : "live"
  }));
  if (scope?.live) {
    scope.reads.set(key, lookup);
    void lookup.then(found => { if (!("endpoints" in found)) scope.reads.delete(key); }, () => { scope.reads.delete(key); });
  }
  return lookup;
}

async function lookupCloudBrowserEndpointsUntraced(orgId: string, sessionId: string, browserId: string | null): Promise<EndpointLookup> {
  if (browserId === null) return { gone: "endpoint_missing" };
  const result = await client().getBrowser(cloudBrowserSecret(), browserId, { deadline: deadline() });
  if (!result.ok) {
    if (result.code === "provider_not_found") return { gone: "provider_not_found" };
    /* A durable provider refusal while the browser should be alive is the
       same outage that later shows up as dead egress on the surviving
       tunnel, so the reason is remembered for the failures that follow it.
       A retryable answer is a hiccup, not evidence of an outage. */
    if (!result.retryable) noteBrowserEgressReason(orgId, sessionId, failureMessage(result));
    throw new CloudBrowserProviderError(result);
  }
  if (result.browser.status === "stopped") return { gone: "provider_stopped" };
  return { endpoints: { cdpUrl: result.browser.cdpUrl, liveUrl: result.browser.liveUrl } };
}

/**
 * The provider still lists this browser as running but shows no endpoint. It is
 * not gone, and it may be saving to the profile, so a replacement must not start
 * beside it. It is stopped first. The binding is released only after the stop is
 * confirmed, and the stop is stamped so the replacement waits for the profile
 * save. An unconfirmed stop keeps the binding and fails the call as retryable.
 */
function releaseEndpointlessBrowser(orgId: string, memberKey: string, epoch: number, browserId: string, profileId: string | null): Promise<void> {
  return browserStep("cloud.release_endpointless", async () => {
    const stoppedAt = new Date();
    const stopped = await client().stopBrowser(cloudBrowserSecret(), browserId, { deadline: deadline() });
    if (!stopped.ok && stopped.code !== "provider_not_found") {
      console.warn("cloud browser without an endpoint could not be stopped", { orgId, code: stopped.code });
      throw new CloudBrowserProfileBusyError("stopping");
    }
    if (profileId !== null) await markCloudBrowserProfileStopped(orgId, memberKey, profileId, stopped.ok ? stopped.finishedAt ?? stoppedAt : stoppedAt).catch(browserSwallowed("cloud.mark_profile_stopped", false));
    await markCloudPersonBrowserGone(orgId, memberKey, epoch).catch(browserSwallowed("cloud.mark_person_gone", false));
  }, { provider_browser_id: browserId, person_epoch: epoch });
}

/**
 * The bearer endpoints are never persisted: each operation asks the provider for them
 * with the deployment key, so a row that outlives its browser cannot leak a
 * live credential and no credential ever sits in a database.
 */
export async function cloudBrowserEndpoints(browser: CloudBrowser): Promise<CloudBrowserEndpoints | null> {
  if (!await cloudBrowserProfileAdmitted(browser)) {
    browserEvent("cloud.profile_not_admitted", { generation: browser.generation, provider_browser_id: browser.browserId });
    return null;
  }
  const found = await lookupCloudBrowserEndpoints(browser.orgId, browser.sessionId, browser.browserId);
  return "endpoints" in found ? found.endpoints : null;
}

/** A browser without a profile, or with one that is no longer the member's current profile, is unusable. */
async function cloudBrowserProfileAdmitted(browser: CloudBrowser): Promise<boolean> {
  if (browser.profileId === null || browser.memberKey === null) return false;
  const profile = await cloudBrowserProfile(browser.orgId, browser.memberKey).catch(browserSwallowed("cloud.profile_read", null));
  return profile !== null && profile.status === "ready" && profile.providerProfileId === browser.profileId
    && (browser.profileGeneration === null || profile.generation === browser.profileGeneration);
}

/** The member's shared browser is starting, stopping, or the last save is still settling, and the wait ran out. No chat's work is touched. */
export class CloudBrowserProfileBusyError extends Error {
  readonly code = "browser_profile_busy";
  readonly retryable = true;
  constructor(readonly reason: CloudBrowserClaimBusy) {
    super(reason === "settling"
      ? "This person's browser profile is still saving. Try again in a moment."
      : "This person's browser is changing state. Try again in a moment.");
    this.name = "CloudBrowserProfileBusyError";
  }
}

/** The member left the workspace. Their browser and profile are being removed, and nothing may start or attach them. */
export class CloudBrowserMemberDepartedError extends Error {
  readonly code = "member_departed";
  readonly retryable = false;
  constructor() {
    super("This person has left the workspace, so their browser is no longer available.");
    this.name = "CloudBrowserMemberDepartedError";
  }
}

interface MemberProfile { readonly providerProfileId: string; readonly generation: number }

/**
 * The member's browser-use profile, created once and reused so website logins
 * survive across browsers. A row from before the profile lifecycle is reset
 * first: its provider profile is deleted and a fresh one created, so a login
 * saved long ago never comes back. A provider failure here fails the start.
 * No browser opens without the member's profile.
 */
function ensureCloudBrowserProfile(orgId: string, memberKey: string): Promise<MemberProfile> {
  return browserStep("cloud.profile", () => ensureCloudBrowserProfileUntraced(orgId, memberKey), profile => ({
    provider_profile_id: profile?.providerProfileId, profile_generation: profile?.generation
  }));
}

async function ensureCloudBrowserProfileUntraced(orgId: string, memberKey: string): Promise<MemberProfile> {
  let provisioning: { provisioningToken: string } | null = null;
  const reset = await resetLegacyCloudBrowserProfile(orgId, memberKey);
  if (reset !== null) {
    browserEvent("cloud.profile_legacy_reset", { had_provider_profile: reset.previousProviderProfileId !== null });
    provisioning = reset.profile;
    if (reset.previousProviderProfileId !== null) {
      const removed = await client().deleteProfile?.(cloudBrowserSecret(), reset.previousProviderProfileId, { deadline: deadline() })
        .catch(browserSwallowed("provider.delete_profile", null)) ?? null;
      if (removed === null || !removed.ok) {
        console.warn("cloud browser legacy profile delete failed", { orgId, code: removed?.code ?? "provider_unavailable" });
      }
    }
  } else {
    const existing = await cloudBrowserProfile(orgId, memberKey);
    if (existing?.departingAt != null) throw new CloudBrowserMemberDepartedError();
    if (existing !== null && existing.status === "ready" && existing.providerProfileId !== null) {
      return { providerProfileId: existing.providerProfileId, generation: existing.generation };
    }
    const claim = await claimCloudBrowserProfile(orgId, memberKey);
    if (!claim.claimed) {
      /* Another session is creating this member's profile right now. */
      const waitMs = cloudBrowserClaimWaitMs();
      const waitUntil = Date.now() + waitMs;
      let latest = await cloudBrowserProfile(orgId, memberKey);
      while (latest?.status === "provisioning" && Date.now() < waitUntil) {
        await new Promise(resolve => setTimeout(resolve, CLOUD_BROWSER_CLAIM_POLL_MS));
        latest = await cloudBrowserProfile(orgId, memberKey);
      }
      if (latest?.status === "ready" && latest.providerProfileId !== null) {
        return { providerProfileId: latest.providerProfileId, generation: latest.generation };
      }
      browserEvent("cloud.profile_wait_expired", { status: latest?.status ?? "missing", waited_ms: waitMs });
      throw new Error("The cloud browser profile is not available. Try again in a moment.");
    }
    provisioning = claim.profile;
  }
  try {
    const created = await client().createProfile(cloudBrowserSecret(), {
      deadline: deadline(),
      name: `puffle ${orgId}`,
      userId: memberKey
    });
    if (!created.ok) {
      console.warn("cloud browser profile create failed", { orgId, code: created.code });
      throw new CloudBrowserProviderError(created);
    }
    const completed = await completeCloudBrowserProfile(orgId, memberKey, provisioning.provisioningToken, created.profileId);
    if (completed === null) throw new Error("The cloud browser profile could not be recorded.");
    return { providerProfileId: created.profileId, generation: completed.generation };
  } finally {
    const latest = await cloudBrowserProfile(orgId, memberKey).catch(browserSwallowed("cloud.profile_read", null));
    if (latest?.status !== "ready") {
      await failCloudBrowserProfile(orgId, memberKey, provisioning.provisioningToken).catch(browserSwallowed("cloud.profile_fail", undefined));
    }
  }
}

/**
 * Waits until a write newer than the last stop proves its save landed, or the
 * remaining settle time ends, then records the stop as settled so no other
 * start waits on it again. Only `updatedAt` confirms: `lastUsedAt` stamps use,
 * not a save. A provider error ends the wait. Never throws: the settle can
 * only degrade to attaching the profile as it is.
 */
async function settleCloudProfile(
  orgId: string,
  memberKey: string,
  profileId: string,
  stoppedAt: Date,
  remainingMs: number
): Promise<void> {
  const facts: { outcome: string; polls: number; last_failure?: string } = { outcome: "deadline", polls: 0 };
  await browserStep("cloud.profile_settle", async () => {
    const waitUntil = Date.now() + Math.max(0, remainingMs);
    try {
      const secret = cloudBrowserSecret();
      while (true) {
        facts.polls += 1;
        const result = await client().getProfile(secret, profileId, { deadline: Math.min(deadline(), waitUntil + CLOUD_BROWSER_DEADLINE_MS) })
          .catch(browserSwallowed("provider.get_profile", null));
        if (result !== null && result.ok && result.profile.updatedAt.getTime() > stoppedAt.getTime()) { facts.outcome = "saved"; break; }
        if (result !== null && !result.ok) facts.last_failure = result.code;
        if (result !== null && !result.ok && !result.retryable) { facts.outcome = "provider_refused"; break; }
        const remaining = waitUntil - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(CLOUD_BROWSER_PROFILE_SETTLE_POLL_MS, remaining)));
      }
    } catch (cause) {
      /* Settling only ever degrades to attaching as is. */
      facts.outcome = "error";
      browserSwallowed("cloud.profile_settle", undefined)(cause);
    }
    await markCloudBrowserProfileSettled(orgId, memberKey, stoppedAt).catch(browserSwallowed("cloud.mark_profile_settled", undefined));
  }, () => ({ ...facts, remaining_ms: remainingMs, stopped_at: stoppedAt.toISOString() }));
}

/**
 * Takes the session's provision claim together with the member's profile. The
 * claim itself refuses while another browser holds the profile, so the check
 * and the claim cannot be separated by a competing start. A save that is still
 * settling is waited out here, then the claim is tried again.
 */
async function claimCloudBrowserWithProfile(
  orgId: string,
  sessionId: string,
  memberKey: string,
  timings?: BrowserStartupStages
): Promise<{ claim: Exclude<CloudBrowserProfileClaim, { busy: CloudBrowserClaimBusy }>; profile: MemberProfile }> {
  const facts: Record<string, string | number> = { busy_waits: 0, profile_changes: 0, settles: 0 };
  return browserStep("cloud.claim", () => claimCloudBrowserWithProfileUntraced(orgId, sessionId, memberKey, facts, timings), result => ({
    ...facts,
    claimed: result?.claim.claimed,
    role: result !== undefined && result.claim.claimed ? result.claim.person.role : undefined
  }));
}

async function claimCloudBrowserWithProfileUntraced(
  orgId: string,
  sessionId: string,
  memberKey: string,
  facts: Record<string, string | number>,
  timings?: BrowserStartupStages
): Promise<{ claim: Exclude<CloudBrowserProfileClaim, { busy: CloudBrowserClaimBusy }>; profile: MemberProfile }> {
  const profileStarted = performance.now();
  const settleMs = cloudProfileSettleWaitMs();
  const waitUntil = Date.now() + cloudBrowserClaimWaitMs() + settleMs;
  let profileChanges = 0;
  try {
    while (true) {
      const profile = await ensureCloudBrowserProfile(orgId, memberKey);
      let claim: CloudBrowserProfileClaim;
      try {
        claim = await claimCloudBrowserProvision(orgId, sessionId, {
          memberKey, profileId: profile.providerProfileId, profileGeneration: profile.generation, settleMs
        });
      } catch (error) {
        /* The profile row changed between the read and the claim, for example
           a reset by a competing start. Read it again. */
        if (error instanceof Error && /no longer available for new browsers/u.test(error.message)
            && (profileChanges += 1) < CLOUD_BROWSER_PROFILE_CLAIM_ATTEMPTS) { facts.profile_changes = profileChanges; continue; }
        if (error instanceof Error && /profile is departing/u.test(error.message)) throw new CloudBrowserMemberDepartedError();
        throw error;
      }
      if (!("busy" in claim)) return { claim, profile };
      if (claim.busy === "settling" && claim.stoppedAt !== undefined) {
        facts.settles = Number(facts.settles) + 1;
        await settleCloudProfile(orgId, memberKey, profile.providerProfileId, claim.stoppedAt, claim.settleRemainingMs ?? 0);
        continue;
      }
      /* Another chat is starting the shared browser, or its last stop is still
         finishing. Both end within seconds, and then this chat attaches. */
      facts.busy_waits = Number(facts.busy_waits) + 1;
      facts.last_busy = claim.busy;
      if (Date.now() >= waitUntil) throw new CloudBrowserProfileBusyError(claim.busy);
      await new Promise(resolve => setTimeout(resolve, CLOUD_BROWSER_CLAIM_POLL_MS));
    }
  } finally {
    if (timings !== undefined) timings.profile = performance.now() - profileStarted;
  }
}

async function createCloudBrowser(
  orgId: string,
  sessionId: string,
  memberKey: string,
  memberCountry: string | null = null,
  timings?: BrowserStartupStages,
  retries = 2
): Promise<{ browser: CloudBrowser; endpoints: CloudBrowserEndpoints; attached: boolean }> {
  return browserStep("cloud.create", () => createCloudBrowserUntraced(orgId, sessionId, memberKey, memberCountry, timings, retries), result => ({
    retries_left: retries,
    attached: result?.attached,
    generation: result?.browser.generation,
    provider_browser_id: result?.browser.browserId,
    person_epoch: result?.browser.personEpoch,
    proxy_country: cloudBrowserProxyCountry(memberCountry) ?? "none"
  }));
}

async function createCloudBrowserUntraced(
  orgId: string,
  sessionId: string,
  memberKey: string,
  memberCountry: string | null,
  timings: BrowserStartupStages | undefined,
  retries: number
): Promise<{ browser: CloudBrowser; endpoints: CloudBrowserEndpoints; attached: boolean }> {
  const { claim, profile } = await claimCloudBrowserWithProfile(orgId, sessionId, memberKey, timings);
  if (!claim.claimed) {
    const waitMs = cloudBrowserClaimWaitMs() + cloudProfileSettleWaitMs();
    browserEvent("cloud.create_waiting_for_other_provision", { wait_ms: waitMs });
    const deadlineAt = Date.now() + waitMs;
    while (Date.now() < deadlineAt) {
      const waiting = await activeCloudBrowser(orgId, sessionId);
      if (waiting !== null && waiting.memberKey === memberKey && !expiringSoon(waiting)
          && waiting.privateLogin === true && waiting.profileId === profile.providerProfileId) {
        /* Reuse still owes the row its activity mark: a sweep claim released
           after a failed stop leaves the old last_used_at, so without this
           touch the next sweep could stop a browser this call is driving. */
        if (await touchCloudBrowser(orgId, sessionId, waiting.generation)) {
          const endpoints = await cloudBrowserEndpoints(waiting).catch(browserSwallowed("cloud.endpoints", null));
          if (endpoints?.cdpUrl != null) return { browser: waiting, endpoints, attached: waiting.personEpoch !== null };
        }
      }
      await new Promise(resolve => setTimeout(resolve, CLOUD_BROWSER_CLAIM_POLL_MS));
    }
    throw new Error("Another browser provision for this session is still running.");
  }

  const token = claim.token;
  browserEvent("cloud.claimed", { role: claim.person.role, person_epoch: claim.person.epoch,
    previous_provider_browser_id: claim.person.role === "starter" ? claim.person.previousBrowserId : undefined,
    shared_provider_browser_id: claim.person.role === "attacher" ? claim.person.browserId : undefined });
  if (claim.person.role === "attacher") {
    /* The member's browser is already live: join it. Nothing is created and
       nothing is stopped, whatever happens to this chat's own row. */
    const joined = claim.person;
    try {
      const found = await lookupCloudBrowserEndpoints(orgId, sessionId, joined.browserId);
      if ("endpoints" in found && found.endpoints.cdpUrl == null) {
        /* Running at the provider with no endpoint: stop it before anything replaces it. */
        browserEvent("cloud.shared_browser_unusable", { reason: "endpoint_missing", retries_left: retries });
        await releaseEndpointlessBrowser(orgId, memberKey, joined.epoch, joined.browserId, profile.providerProfileId);
        await failCloudBrowserProvision(orgId, sessionId, token);
        if (retries > 0) return createCloudBrowser(orgId, sessionId, memberKey, memberCountry, timings, retries - 1);
        throw new Error("The cloud browser provider no longer has this person's browser.");
      }
      if (!("endpoints" in found)) {
        /* The provider lost the shared browser. Every chat on it is on a dead
           browser, so the shared row is released and this start tries again. */
        browserEvent("cloud.shared_browser_unusable", { reason: found.gone, retries_left: retries });
        await markCloudPersonBrowserGone(orgId, memberKey, joined.epoch);
        await failCloudBrowserProvision(orgId, sessionId, token);
        if (retries > 0) return createCloudBrowser(orgId, sessionId, memberKey, memberCountry, timings, retries - 1);
        throw new Error("The cloud browser provider no longer has this person's browser.");
      }
      const finished = await completeCloudBrowserProvision({
        orgId, sessionId, memberKey, token,
        browserId: joined.browserId,
        profileId: profile.providerProfileId,
        profileGeneration: profile.generation,
        personEpoch: joined.epoch,
        privateLogin: true,
        providerTimeoutAt: joined.providerTimeoutAt
      });
      if (finished === null) throw new Error("Cloud browser provision completion could not be recorded.");
      return { browser: finished, endpoints: found.endpoints, attached: true };
    } catch (error) {
      await failCloudBrowserProvision(orgId, sessionId, token).catch(browserSwallowed("cloud.fail_provision", undefined));
      throw error;
    }
  }

  const starter = claim.person;
  let createdBrowserId: string | undefined;
  let providerCreateUncertain = false;
  if (starter.previousBrowserId !== undefined) {
    /* A start or stop that never finished left this provider browser possibly
       running on the profile. Two browsers on one profile overwrite each other's
       logins, so it is stopped and the stop confirmed before another is created.
       An unconfirmed stop frees this chat's row and keeps the shared binding, so
       the next start stops the same browser again. */
    const stoppedAt = new Date();
    const stopped = await client().stopBrowser(cloudBrowserSecret(), starter.previousBrowserId, { deadline: deadline() })
      .catch(browserSwallowed("provider.stop_browser", null));
    if (stopped === null || (!stopped.ok && stopped.code !== "provider_not_found")) {
      browserEvent("cloud.previous_browser_stop_unconfirmed", { previous_provider_browser_id: starter.previousBrowserId,
        failure_code: stopped === null ? "threw" : stopped.ok ? undefined : stopped.code });
      await failCloudBrowserProvision(orgId, sessionId, token).catch(browserSwallowed("cloud.fail_provision", undefined));
      throw new CloudBrowserProfileBusyError("stopping");
    }
    /* A browser the provider no longer has ended long ago, and its profile
       save with it, so no new save can follow this stop. Waiting for one would
       only hold the person's browser start for the whole settle window. */
    if (!stopped.ok || stopped.confirmation !== "provider_not_found") {
      if (await markCloudBrowserProfileStopped(orgId, memberKey, profile.providerProfileId, stopped.ok ? stopped.finishedAt ?? stoppedAt : stoppedAt).catch(browserSwallowed("cloud.mark_profile_stopped", false))) {
        const marked = await cloudBrowserProfile(orgId, memberKey);
        if (marked?.providerProfileId === profile.providerProfileId && marked.generation === profile.generation && marked.lastBrowserStoppedAt) await settleCloudProfile(orgId, memberKey, profile.providerProfileId, marked.lastBrowserStoppedAt,
          Math.max(0, cloudProfileSettleWaitMs() - (Date.now() - marked.lastBrowserStoppedAt.getTime())));
      }
    }
  }
  try {
    const created = await timeBrowserStartup(timings, "provider", () => client().createBrowser(cloudBrowserSecret(), {
      browserScreenHeight: CLOUD_BROWSER_SCREEN_HEIGHT,
      browserScreenWidth: CLOUD_BROWSER_SCREEN_WIDTH,
      deadline: deadline(),
      profileId: profile.providerProfileId,
      proxyCountryCode: cloudBrowserProxyCountry(memberCountry),
      timeoutMinutes: cloudBrowserTimeoutMinutes(),
      metadata: { source: "puffle" },
      enableRecording: false
    }));
    if (!created.ok) {
      browserEvent("cloud.provider_create_failed", { failure_code: created.code, retryable: created.retryable });
      providerCreateUncertain = created.retryable || created.code === "provider_invalid_response";
      if (!created.retryable) noteBrowserEgressReason(orgId, sessionId, failureMessage(created));
      throw new CloudBrowserProviderError(created);
    }
    /* A fresh browser gets a fresh tunnel: any remembered outage for this
       session belongs to the browser it replaced. */
    clearBrowserEgressReason(orgId, sessionId);
    createdBrowserId = created.browser.id;
    providerCreateUncertain = true;
    if (!await recordCloudBrowserProvisionAllocation({ orgId, sessionId, token, browserId: created.browser.id })
        || !await recordCloudPersonBrowserAllocation(orgId, memberKey, token, created.browser.id, created.browser.timeoutAt)) {
      providerCreateUncertain = true;
      throw new Error("Cloud browser allocation could not be recorded.");
    }
    const finished = await completeCloudBrowserProvision({
      orgId,
      sessionId,
      memberKey,
      token,
      browserId: created.browser.id,
      profileId: profile.providerProfileId,
      profileGeneration: profile.generation,
      personEpoch: starter.epoch,
      privateLogin: true,
      providerTimeoutAt: created.browser.timeoutAt
    });
    if (finished === null) throw new Error("Cloud browser provision completion could not be recorded.");
    /* Published last: other chats may attach only to a browser whose starter
       finished recording it. */
    if (await completeCloudPersonBrowser(orgId, memberKey, token) === null) {
      throw new Error("Cloud browser could not be published for this person's other chats.");
    }
    providerCreateUncertain = false;
    return {
      browser: finished,
      endpoints: { cdpUrl: created.browser.cdpUrl, liveUrl: created.browser.liveUrl },
      attached: false
    };
  } catch (error) {
    // Creation may finish after a concurrent stop invalidated our claim. Clean
    // up that exact provider resource, never whichever browser now owns the row.
    let stopConfirmed = false;
    if (createdBrowserId !== undefined) {
      try {
        const stopped = await client().stopBrowser(cloudBrowserSecret(), createdBrowserId, { deadline: deadline() });
        if (stopped.ok) {
          stopConfirmed = true;
          const current = await cloudBrowser(orgId, sessionId);
          if (current?.browserId === createdBrowserId) {
            await markCloudBrowserStopped(orgId, sessionId, current.generation, current.generation);
          }
        }
      } catch (cause) {
        /* Keep its binding for the durable removal/stop retry to confirm. */
        browserSwallowed("cloud.cleanup_created_browser", undefined)(cause);
      }
    }
    browserEvent("cloud.create_rolled_back", { provider_browser_id: createdBrowserId, provider_create_uncertain: providerCreateUncertain,
      stop_confirmed: stopConfirmed, error_name: error instanceof Error ? error.name : typeof error,
      error_message: error instanceof Error ? error.message : String(error) });
    if (!providerCreateUncertain || stopConfirmed) {
      await failCloudBrowserProvision(orgId, sessionId, token).catch(browserSwallowed("cloud.fail_provision", undefined));
      await failCloudPersonBrowser(orgId, memberKey, token).catch(browserSwallowed("cloud.fail_person_browser", undefined));
    }
    throw error;
  }
}

async function ensureRecordedBrowserTab(browser: CloudBrowser, endpoints: CloudBrowserEndpoints): Promise<void> {
  const epoch = browser.personEpoch;
  if (epoch === null || (await cloudBrowserTabs(browser.orgId, browser.sessionId, epoch)).length > 0) return;
  // The optional start page may time out before recording a target. The
  // viewer can show only owned targets, so create a new one rather than adopt a page.
  const targetId = await browserStep("cloud.open_tab", () => openCloudBrowserTab(endpoints.cdpUrl, CLOUD_BROWSER_START_URL),
    target => ({ opened: typeof target === "string", ownership_repair: true }));
  if (targetId === null) throw new Error("The browser page could not be opened. Try again.");
  await browserStep("cloud.record_tab", () => recordCloudBrowserTab(browser.orgId, browser.sessionId, epoch, targetId));
}

/**
 * Why the caller doubts a browser the provider still lists as active. A harness
 * attempt that failed passes its reason: a relay failure on the provider side,
 * or a harness that could not start on a relay that was ready. A script that
 * timed out passes `call_timeout`. The pane passes only that the person retried
 * after losing the line. `generation` fences the check to the browser that
 * failed, and `signal` ends the wait when the call is cancelled.
 */
export interface CloudBrowserResponsivenessCheck {
  readonly trigger: "harness" | "pane" | "script_timeout";
  readonly generation?: number;
  readonly relayReason?: string;
  /** The last web page this call's script opened, origin and path only, when it opened one. */
  readonly openedPage?: string;
  readonly signal?: AbortSignal;
  /** Only an explicit restart scope permits discarding page state. A page restart cannot stop the shared browser. */
  readonly restart?: "check" | "page" | "browser";
}

type CloudBrowserVerdict =
  | { readonly kind: "healthy" }
  | { readonly kind: "browser_hung" }
  | { readonly kind: "tab_hung"; readonly tabs: readonly string[] };

type ProbeOutcome = "answered" | "timeout" | "no_answer";

/** One command on a fresh socket, so a socket another operation holds cannot answer for the browser. */
async function probeCdp(cdpUrl: string, method: string, params?: Record<string, unknown>, targetId?: string): Promise<ProbeOutcome> {
  const timeout = AbortSignal.timeout(CLOUD_BROWSER_PROBE_TIMEOUT_MS);
  const result = await cookieCdp(cdpUrl, method, params, url => new WebSocket(url), timeout, targetId).catch(browserSwallowed("cloud.probe", null));
  return result !== null ? "answered" : timeout.aborted ? "timeout" : "no_answer";
}

interface CloudBrowserObservation {
  readonly browserOutcome: ProbeOutcome;
  readonly browserMs: number;
  readonly tabsProbed: number;
  readonly hungTabs: readonly string[];
  /** Recorded tabs that did not answer because the browser no longer lists them. Their records are removed. */
  readonly goneTabs: number;
  readonly tabMs: number | undefined;
}

/**
 * Looks once. The browser process is asked first. When it answers, each tab
 * this chat recorded is asked to evaluate `1`, because a page renderer can hang
 * while the browser process is fine, and the provider's own status and the
 * browser-level answer both look healthy then. Only this chat's recorded tabs
 * are ever asked about.
 */
async function observeCloudBrowser(browser: CloudBrowser, cdpUrl: string): Promise<CloudBrowserObservation> {
  const started = performance.now();
  const browserOutcome = await probeCdp(cdpUrl, "Browser.getVersion");
  const browserMs = Math.round(performance.now() - started);
  if (browserOutcome !== "answered") return { browserOutcome, browserMs, tabsProbed: 0, hungTabs: [], goneTabs: 0, tabMs: undefined };
  const tabs = browser.personEpoch === null ? []
    : await cloudBrowserTabs(browser.orgId, browser.sessionId, browser.personEpoch).catch(browserSwallowed("cloud.tabs_read", [] as string[]));
  const tabStarted = performance.now();
  const outcomes = await Promise.all(tabs.map(tab => probeCdp(cdpUrl, "Runtime.evaluate", { expression: "1" }, tab)));
  const tabMs = tabs.length === 0 ? undefined : Math.round(performance.now() - tabStarted);
  let hungTabs = tabs.filter((_tab, index) => outcomes[index] !== "answered");
  let goneTabs = 0;
  if (hungTabs.length > 0) {
    /* A tab the person or the page closed while no relay was open keeps its record and cannot be attached.
       It is gone, not hung: its record is removed and it is never reported as a restart. */
    const listed = await browserTargets(cdpUrl);
    if (listed !== null) {
      const present = new Set(listed.map(target => target.targetId));
      const gone = hungTabs.filter(tab => !present.has(tab));
      for (const tab of gone) await removeCloudBrowserTab(browser.orgId, browser.sessionId, tab).catch(browserSwallowed("cloud.remove_tab", undefined));
      hungTabs = hungTabs.filter(tab => present.has(tab));
      goneTabs = gone.length;
    }
  }
  return { browserOutcome, browserMs, tabsProbed: tabs.length, hungTabs, goneTabs, tabMs };
}

function verdictOf(observation: CloudBrowserObservation): CloudBrowserVerdict {
  if (observation.browserOutcome !== "answered") return { kind: "browser_hung" };
  return observation.hungTabs.length > 0 ? { kind: "tab_hung", tabs: observation.hungTabs } : { kind: "healthy" };
}

/**
 * Acts only on a resource that failed both observations. The browser is replaced
 * when the browser process stayed silent both times. A tab is closed when the
 * browser answered both times and the tab stayed silent both times, because a tab
 * probed while the browser itself was silent proves nothing about the tab. Anything
 * that failed once is kept, and a later failure starts a new check.
 */
function decideCloudBrowser(first: CloudBrowserObservation, second: CloudBrowserObservation):
  { readonly verdict: CloudBrowserVerdict; readonly keepReason?: "recovered" | "not_failed_twice" } {
  if (verdictOf(second).kind === "healthy") return { verdict: { kind: "healthy" }, keepReason: "recovered" };
  if (first.browserOutcome !== "answered" && second.browserOutcome !== "answered") return { verdict: { kind: "browser_hung" } };
  const tabs = second.hungTabs.filter(tab => first.hungTabs.includes(tab));
  return tabs.length > 0 ? { verdict: { kind: "tab_hung", tabs } } : { verdict: { kind: "healthy" }, keepReason: "not_failed_twice" };
}

/** Waits, and says false when the call was cancelled meanwhile. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const done = (waited: boolean) => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve(waited); };
    const onAbort = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * The one place that decides a browser, or a tab of it, is dead. The provider's
 * REST answer only says the browser exists, and a Chrome frozen by a heavy page
 * still exists. A first observation that finds nothing wrong ends the check. One
 * that finds something wrong is repeated after `CLOUD_BROWSER_RECHECK_MS`, and
 * only a resource that failed both observations is acted on, so a freeze that
 * clears by itself, or a new failure that appears during the pause, costs nobody a
 * tab or a browser. The verdicts:
 *
 * - `browser_hung`: the browser process stayed silent both times. It is replaced for every chat on it.
 * - `tab_hung`: the browser answered both times and some of this chat's tabs stayed silent both times. Only those tabs are replaced.
 * - `healthy`: everything answered, the second look answered, or nothing failed twice.
 *
 * A call cancelled during the pause, or while the second observation ran, acts on
 * nothing. Every observation is a `cloud.responsiveness_probe` event.
 */
async function checkCloudBrowser(browser: CloudBrowser, cdpUrl: string, check: CloudBrowserResponsivenessCheck): Promise<CloudBrowserVerdict> {
  if (check.generation !== undefined && check.generation !== browser.generation) return { kind: "healthy" };
  const record = (observation: CloudBrowserObservation, number: 1 | 2, decision: string, reason?: string) => browserEvent("cloud.responsiveness_probe", {
    trigger: check.trigger,
    relay_reason: check.relayReason,
    observation: number,
    browser_outcome: observation.browserOutcome,
    browser_ms: observation.browserMs,
    tabs_probed: observation.tabsProbed,
    tabs_hung: observation.hungTabs.length,
    tabs_gone: observation.goneTabs,
    tab_ms: observation.tabMs,
    timeout_ms: CLOUD_BROWSER_PROBE_TIMEOUT_MS,
    decision,
    reason,
    generation: browser.generation,
    provider_browser_id: browser.browserId,
    person_epoch: browser.personEpoch
  });
  const first = await observeCloudBrowser(browser, cdpUrl);
  const failed = verdictOf(first).kind;
  if (failed === "healthy") { record(first, 1, "keep", "answered"); return { kind: "healthy" }; }
  record(first, 1, "recheck");
  if (!await pause(cloudBrowserRecheckMs(check.trigger, failed), check.signal)) {
    browserEvent("cloud.responsiveness_recheck_cancelled", { trigger: check.trigger, stage: "pause" });
    return { kind: "healthy" };
  }
  const second = await observeCloudBrowser(browser, cdpUrl);
  const { verdict, keepReason } = decideCloudBrowser(first, second);
  /* The second observation can take 10 s. A call cancelled meanwhile must not close a tab or stop a browser. */
  if (verdict.kind !== "healthy" && check.signal?.aborted) {
    record(second, 2, "keep", "cancelled");
    browserEvent("cloud.responsiveness_recheck_cancelled", { trigger: check.trigger, stage: "second_observation" });
    return { kind: "healthy" };
  }
  record(second, 2, verdict.kind === "healthy" ? "keep" : verdict.kind === "tab_hung" ? "replace_tab" : "replace_browser", keepReason);
  return verdict;
}

/** How many times a closed tab is looked for in the browser's own list, and the pause between looks. A page can take a moment to leave the list after its close is acknowledged. */
const CLOUD_BROWSER_CLOSE_CONFIRM_READS = 3;
const CLOUD_BROWSER_CLOSE_CONFIRM_PAUSE_MS = 250;

/**
 * Takes this chat's hung tabs away from the chat, closes them, and forgets a tab
 * only once the browser's own list no longer has it. `closeCloudBrowserTabs`
 * returns normally on a socket error, a timeout and an error reply, so its
 * return proves nothing. A tab still listed afterwards, or a browser that does
 * not answer the list, stays recorded as retired: every reader of the chat's tabs
 * skips it, so the chat gets a fresh tab from the usual tab repair, and the next
 * check closes it again, together with the newly hung ones. A pane recovery may
 * reopen its safe address in a fresh tab, without replaying website actions.
 */
async function closeFrozenTabs(browser: CloudBrowser, memberKey: string, cdpUrl: string, hung: readonly string[], check: CloudBrowserResponsivenessCheck): Promise<string | undefined> {
  if (browser.personEpoch === null) return undefined;
  const epoch = browser.personEpoch;
  const earlier = await retiredCloudBrowserTabs(browser.orgId, browser.sessionId, epoch).catch(browserSwallowed("cloud.tabs_read", [] as string[]));
  if (hung.length === 0 && earlier.length === 0) return undefined;
  return await browserStep("cloud.restart_tabs", async () => {
    await retireCloudBrowserTabs(browser.orgId, browser.sessionId, epoch, hung);
    const targets = [...new Set([...hung, ...earlier])];
    const page = hung.length === 0 ? undefined : hungTabPage(await browserTargets(cdpUrl), hung);
    await closeCloudBrowserTabs(cdpUrl, targets).catch(browserSwallowed("cloud.close_tabs", undefined));
    const gone = await confirmedGoneTargets(cdpUrl, targets);
    for (const tab of gone) await removeCloudBrowserTab(browser.orgId, browser.sessionId, tab);
    if (hung.length > 0) await clearCloudBrowserResumeUrls(browser.orgId, memberKey, epoch, browser.sessionId);
    /* The pane's restart reaches only the pane. The next browser tool result tells the model its page was discarded. */
    if (hung.length > 0 && check.trigger === "pane") {
      await recordCloudBrowserTabRestartNotice(browser.orgId, browser.sessionId, browser.generation, page).catch(browserSwallowed("cloud.tab_restart_notice", false));
    }
    browserEvent(hung.length > 0 ? "cloud.tab_restarted" : "cloud.tab_close_retried", { reason: "hung_tab", trigger: check.trigger, relay_reason: check.relayReason,
      tabs_closed: gone.length, tabs_close_unconfirmed: targets.length - gone.length, tabs_retried: earlier.length,
      generation: browser.generation, provider_browser_id: browser.browserId, person_epoch: browser.personEpoch });
    return page;
  }, { tabs: hung.length, retired_tabs: earlier.length });
}

interface BrowserTarget { readonly targetId: string; readonly url: string | undefined }

/** The browser process's own list of targets on a fresh socket, or null when it did not answer. */
async function browserTargets(cdpUrl: string): Promise<readonly BrowserTarget[] | null> {
  const answer = await cookieCdp(cdpUrl, "Target.getTargets", {}, url => new WebSocket(url), AbortSignal.timeout(CLOUD_BROWSER_PROBE_TIMEOUT_MS))
    .catch(browserSwallowed("cloud.get_targets", null));
  const infos: unknown = answer?.targetInfos;
  if (!Array.isArray(infos)) return null;
  return (infos as { targetId?: unknown; url?: unknown }[]).flatMap(info =>
    typeof info?.targetId === "string" ? [{ targetId: info.targetId, url: typeof info.url === "string" ? info.url : undefined }] : []);
}

/** The targets from `targets` that the browser's own list no longer has. A browser that does not answer confirms nothing. */
async function confirmedGoneTargets(cdpUrl: string, targets: readonly string[]): Promise<string[]> {
  const gone = new Set<string>();
  let remaining = [...targets];
  for (let read = 0; read < CLOUD_BROWSER_CLOSE_CONFIRM_READS && remaining.length > 0; read += 1) {
    if (read > 0) await new Promise(resolve => setTimeout(resolve, CLOUD_BROWSER_CLOSE_CONFIRM_PAUSE_MS));
    const listed = await browserTargets(cdpUrl);
    if (listed === null) break;
    const present = new Set(listed.map(target => target.targetId));
    for (const target of remaining) if (!present.has(target)) gone.add(target);
    remaining = remaining.filter(target => present.has(target));
  }
  return targets.filter(target => gone.has(target));
}

/**
 * The page a hung tab was on, provided as a resumption hint. The browser process can answer
 * `Target.getTargets` while the tab does not. Only the origin and path leave this function;
 * queries and fragments can hold tokens.
 */
function hungTabPage(targets: readonly BrowserTarget[] | null, tabs: readonly string[]): string | undefined {
  for (const target of targets ?? []) {
    if (!tabs.includes(target.targetId) || target.url === undefined) continue;
    try {
      const page = webPage(target.url);
      if (page !== undefined) return page;
    } catch { /* A tab on no real page has no address to name. */ }
  }
  return undefined;
}

export interface CloudBrowserReady {
  readonly browser: CloudBrowser;
  readonly endpoints: CloudBrowserEndpoints;
  readonly created: boolean;
  /** This call's explicitly requested page, recorded before startup returns. */
  readonly openedTargetId?: string;
  readonly initialImage?: string;
  /** The previous browser stopped answering and was stopped. Its tabs and page state are gone. */
  readonly replacedUnresponsive?: true;
  /** The browser answered but this chat's tab did not. That tab was closed and replaced, and its page state is gone. */
  readonly tabRestarted?: true;
  /**
   * The page that froze the closed tab or the replaced browser, origin and path only, never its query or fragment.
   * For a tab the browser itself names it. For a whole browser, which cannot answer, it is the page this call opened,
   * or else the one this chat's last call ended on.
   */
  readonly frozenPage?: string;
  readonly recovery?: BrowserRecovery;
}

interface CloudBrowserOpenOptions {
  captureImage?: true;
  imageTiming?: BrowserImageTiming;
  verifyResponsive?: CloudBrowserResponsivenessCheck;
  /** Trusted opener only: creates one owned page instead of a neutral start tab. */
  initialPage?: { url: string; signal?: AbortSignal };
}

async function openRequestedBrowserPage(browser: CloudBrowser, endpoints: CloudBrowserEndpoints,
  page: NonNullable<CloudBrowserOpenOptions["initialPage"]>, operationToken: string | undefined): Promise<string | undefined> {
  const signal = page.signal === undefined ? AbortSignal.timeout(10_000) : AbortSignal.any([page.signal, AbortSignal.timeout(10_000)]);
  if (!operationToken || !browser.memberKey || browser.personEpoch === null || !endpoints.cdpUrl
    || (await activeCloudBrowser(browser.orgId, browser.sessionId))?.generation !== browser.generation) throw new BrowserGenerationFenced();
  // Whole-browser replacement can clear the caller's old lease. Let the
  // existing opener reacquire it before creating a page; do not act here.
  if (!await browserLoginOperationCurrent(browser.orgId, browser.sessionId, browser.memberKey, operationToken)) return undefined;
  signal.throwIfAborted();
  const created = await browserStep("cloud.open_requested_page", () => cookieCdp(endpoints.cdpUrl!, "Target.createTarget",
    { url: page.url, background: false }, undefined, signal));
  if (typeof created?.targetId !== "string") throw new Error("The requested browser page could not be opened.");
  try {
    signal.throwIfAborted();
    if (!await browserLoginOperationCurrent(browser.orgId, browser.sessionId, browser.memberKey, operationToken)
      || (await activeCloudBrowser(browser.orgId, browser.sessionId))?.generation !== browser.generation) throw new BrowserGenerationFenced();
    await recordCloudBrowserTab(browser.orgId, browser.sessionId, browser.personEpoch, created.targetId);
    return created.targetId;
  } catch (cause) {
    await cookieCdp(endpoints.cdpUrl, "Target.closeTarget", { targetId: created.targetId }, undefined, AbortSignal.timeout(5_000)).catch(browserSwallowed("cloud.requested_page_cleanup", null));
    throw cause;
  }
}

/**
 * The session computer's live remote browser. An expired or dead row is
 * stopped before a replacement is claimed, so the provider never sees two.
 * `verifyResponsive` names a browser the caller doubts. It is checked once, and
 * only a browser or tab that fails the check twice is replaced.
 */
export function ensureCloudBrowser(
  orgId: string,
  sessionId: string,
  memberKey: string,
  memberCountry: string | null = null,
  operationToken?: string,
  timings?: BrowserStartupStages,
  options?: CloudBrowserOpenOptions
): Promise<CloudBrowserReady> {
  if (options?.initialPage) {
    const page = new URL(options.initialPage.url);
    if (!operationToken || page.protocol !== "https:" || page.username || page.password || page.href.length > 2048) throw new Error("The requested browser page is invalid.");
  }
  return withBrowserTrace({ scope: { orgId, sessionId, ...browserMemberRoute(memberKey) }, source: "cloud.ensure" },
    () => ensureCloudBrowserUntraced(orgId, sessionId, memberKey, memberCountry, operationToken, timings, options));
}

async function restoreCloudBrowserPage(browser: CloudBrowser, endpoints: CloudBrowserEndpoints, timings?: BrowserStartupStages): Promise<void> {
  const resumeUrl = await cloudBrowserResumeUrlFor(browser.orgId, browser.sessionId, browser.generation);
  if (resumeUrl === null) return;
  const target = browser.personEpoch === null ? undefined : (await cloudBrowserTabs(browser.orgId, browser.sessionId, browser.personEpoch))[0];
  if (target === undefined) throw new Error("The browser opened, but its previous page could not be restored. Try opening it again.");
  if (!await timeBrowserStartup(timings, "home", () => navigateCloudBrowserTab(endpoints.cdpUrl, target, resumeUrl))) {
    const result = await recordCloudBrowserResumeFailure(browser.orgId, browser.sessionId, browser.generation, resumeUrl);
    if (result === null) throw new BrowserGenerationFenced("Browser changed while restoring its page.");
    browserEvent("cloud.resume_failed", { generation: browser.generation, retryable: result === "retry", abandoned: result === "abandoned" });
    if (result === "abandoned") return;
    throw new Error("The browser opened, but its previous page could not be restored. Try opening it again.");
  }
  if (!await markCloudBrowserResumed(browser.orgId, browser.sessionId, browser.generation, resumeUrl)) throw new BrowserGenerationFenced("Browser changed while restoring its page.");
}

/**
 * Reopen only the failed chat's address, never navigate a healthy existing tab. A page
 * is reopened once: if it froze again after an earlier recovery reopened it, the page
 * itself is the likely cause, and reopening it would freeze the new tab or browser too.
 */
async function reopenRecoveredPage(browser: CloudBrowser, endpoints: CloudBrowserEndpoints, page: string | undefined, check: CloudBrowserResponsivenessCheck | undefined): Promise<true | undefined> {
  if (check?.trigger !== "pane" || page === undefined || browser.personEpoch === null) return undefined;
  check.signal?.throwIfAborted();
  if (!await touchCloudBrowser(browser.orgId, browser.sessionId, browser.generation)) throw new BrowserGenerationFenced("Browser changed while restoring its page.");
  if (!await claimCloudBrowserRecoveryReopen(browser.orgId, browser.sessionId, page)) {
    browserEvent("cloud.reopen_skipped", { reason: "froze_after_reopen", generation: browser.generation });
    return undefined;
  }
  const target = await browserStep("cloud.reopen_page", () => openCloudBrowserTab(endpoints.cdpUrl, page, undefined, true),
    target => ({ opened: target !== null, generation: browser.generation }));
  if (target === null) throw new Error("The browser recovered, but its previous page could not be reopened.");
  // A concurrent stop or cancellation must not publish a stale tab or page.
  if (check.signal?.aborted || !await recordCloudBrowserResumeUrl(browser.orgId, browser.sessionId, page, browser.generation)) {
    await closeCloudBrowserTabs(endpoints.cdpUrl!, [target]);
    throw new BrowserGenerationFenced("Browser changed while restoring its page.");
  }
  await recordCloudBrowserTab(browser.orgId, browser.sessionId, browser.personEpoch, target);
  return true;
}

async function ensureCloudBrowserUntraced(
  orgId: string,
  sessionId: string,
  memberKey: string,
  memberCountry: string | null,
  operationToken: string | undefined,
  timings: BrowserStartupStages | undefined,
  options: CloudBrowserOpenOptions | undefined
): Promise<CloudBrowserReady> {
  const existing = await timeBrowserStartup(timings, "lookup", () => activeCloudBrowser(orgId, sessionId));
  let replaced: CloudBrowserReplacedReason | null = null;
  let frozenBrowserPage: string | undefined;
  if (existing !== null) {
    const shared = existing.memberKey === null ? null : await cloudPersonBrowser(orgId, existing.memberKey);
    if (existing.memberKey !== memberKey) replaced = "owner_mismatch";
    else if (existing.privateLogin !== true) replaced = "not_private";
    else if (!await cloudBrowserProfileAdmitted(existing)) replaced = "profile_mismatch";
    else if (shared === null || shared.status !== "active" || shared.epoch !== existing.personEpoch) replaced = "shared_browser_changed";
    else if (expiringSoon(existing)) replaced = "expiring";
    else {
      /* Activity is marked before the provider lookup and the touch reports
         whether it landed on a live row: the idle sweep can only claim a row
         whose last touch predates the window, so a touch that lands means this
         drive owns the row for the rest of the call. A touch that misses means
         the sweep's claim won; fall through and provision a replacement. */
      if (await touchCloudBrowser(orgId, sessionId, existing.generation)) {
        const found = await lookupCloudBrowserEndpoints(orgId, sessionId, existing.browserId);
        if ("endpoints" in found) {
          if (found.endpoints.cdpUrl != null) {
            /* The touch above fences the idle sweep, and the provider just said active.
               The caller's doubt is checked only now, so a browser that answers is
               reused exactly as before. */
            const verdict: CloudBrowserVerdict = options?.verifyResponsive === undefined ? { kind: "healthy" }
              : await checkCloudBrowser(existing, found.endpoints.cdpUrl, options.verifyResponsive);
            const restart = options?.verifyResponsive?.restart ?? (options?.verifyResponsive?.trigger === "pane" ? "check" : "browser");
            if (verdict.kind !== "healthy" && restart !== "browser" && !(verdict.kind === "tab_hung" && restart === "page")) {
              const page = verdict.kind === "tab_hung" ? hungTabPage(await browserTargets(found.endpoints.cdpUrl), verdict.tabs)
                : webPage(await cloudBrowserResumeUrlFor(orgId, sessionId) ?? "");
              return { browser: existing, endpoints: found.endpoints, created: false,
                recovery: { state: "needed", scope: verdict.kind === "tab_hung" ? "page" : "browser", ...(page === undefined ? {} : { page }) } };
            }
            if (verdict.kind !== "browser_hung") {
              /* A tab an earlier restart could not confirm closed is closed again here, with any newly hung one. */
              const frozenPage = options?.verifyResponsive === undefined ? undefined
                : await closeFrozenTabs(existing, memberKey, found.endpoints.cdpUrl, verdict.kind === "tab_hung" ? verdict.tabs : [], options.verifyResponsive);
              const restored = await reopenRecoveredPage(existing, found.endpoints, frozenPage, options?.verifyResponsive);
              const openedTargetId = options?.initialPage
                ? await openRequestedBrowserPage(existing, found.endpoints, options.initialPage, operationToken) : undefined;
              if (!options?.initialPage) {
                await ensureRecordedBrowserTab(existing, found.endpoints);
                await restoreCloudBrowserPage(existing, found.endpoints, timings);
              }
              browserEvent("cloud.reused", { generation: existing.generation, provider_browser_id: existing.browserId,
                person_epoch: existing.personEpoch, provider_timeout_at: existing.providerTimeoutAt?.toISOString() });
              return { browser: existing, endpoints: found.endpoints, created: false,
                ...(openedTargetId === undefined ? {} : { openedTargetId }),
                ...(verdict.kind === "tab_hung" ? { tabRestarted: true as const } : {}),
                ...(verdict.kind === "tab_hung" ? { recovery: { state: "restarted" as const, scope: "page" as const, ...(frozenPage === undefined ? {} : { page: frozenPage }), ...(restored ? { restored } : {}) } } : {}),
                ...(frozenPage === undefined ? {} : { frozenPage }) };
            }
            replaced = "unresponsive";
          } else {
            replaced = "endpoint_missing";
            /* Running at the provider with no endpoint: stop it before anything replaces it. */
            await releaseEndpointlessBrowser(orgId, memberKey, existing.personEpoch!, existing.browserId!, existing.profileId);
          }
        } else {
          replaced = found.gone;
          /* The provider lost the shared browser, so no chat of this person has
             a working browser. Release the shared row before replacing this chat's. */
          await markCloudPersonBrowserGone(orgId, memberKey, existing.personEpoch!).catch(browserSwallowed("cloud.mark_person_gone", false));
        }
      } else {
        replaced = "sweep_claimed";
      }
    }
    browserEvent("cloud.replacing", { reason: replaced ?? "unknown", generation: existing.generation,
      provider_browser_id: existing.browserId, person_epoch: existing.personEpoch,
      shared_status: shared?.status ?? "missing", shared_epoch: shared?.epoch,
      provider_timeout_at: existing.providerTimeoutAt?.toISOString() });
    if (replaced !== "sweep_claimed") {
      try {
        if ((replaced === "expiring" || replaced === "unresponsive") && existing.memberKey !== null && existing.personEpoch !== null) {
          /* The whole browser is near its provider deadline, or frozen for every chat on it: restart it for all of them. */
          if (replaced === "unresponsive") {
            /* The page that froze the browser is the one this call opened, or else the one this chat's last call
               ended on. A frozen browser cannot list its tabs, so it is read from Puffle's own record before the
               replacement forgets it. An owner pane may reopen this safe address once. */
            frozenBrowserPage = options?.verifyResponsive?.openedPage
              ?? webPage(await cloudBrowserResumeUrlFor(orgId, sessionId) ?? "");
          }
          /* The stop fences every attached chat's row before it forgets their pages, so a call that ends on the
             old browser afterwards cannot save the page back. */
          await stopPersonBrowser(orgId, existing.memberKey, existing.personEpoch,
            operationToken === undefined ? undefined : { sessionId, closingToken: operationToken }, { forgetPages: replaced === "unresponsive" });
        }
        if (existing.browserId !== null) await stopCloudBrowser(orgId, sessionId, existing, operationToken);
      } catch (cause) {
        if (replaced === "unresponsive") throw new CloudBrowserUnresponsiveError({ cause });
        throw cause;
      }
    }
  }
  const before = await timeBrowserStartup(timings, "lookup", () => cloudBrowser(orgId, sessionId));
  const created = await createCloudBrowser(orgId, sessionId, memberKey, memberCountry, timings).catch((cause: unknown) => {
    /* The dead browser is already stopped, so a failure here leaves the person with none. */
    throw replaced === "unresponsive" ? new CloudBrowserUnresponsiveError({ cause }) : cause;
  });
  const isNew = created.browser.generation !== before?.generation;
  let initialImage: string | null = null;
  if (isNew && existing !== null && replaced !== null) {
    captureCloudBrowserReplaced({
      orgId, sessionId, memberId: memberKey, reason: replaced,
      previousGeneration: existing.generation, generation: created.browser.generation
    });
  }
  if (isNew) {
    if (!await cloudBrowserProfileAdmitted(created.browser)) {
      browserEvent("cloud.created_profile_retired", { generation: created.browser.generation });
      await stopCloudBrowser(orgId, sessionId, created.browser, operationToken);
      throw new Error("The cloud browser profile is being retired. Start a fresh private browser session instead.");
    }
    /* A provider browser opens on about:blank, which the pane reads as a dead
       white page: the first tab a browser gets is pointed at a real page
       instead. Cosmetic and failure-quiet by contract. */
    const opened: { targetId?: string } = {};
    if (options?.initialPage) {
      // The explicit page below is the first owned tab. No neutral tab or
      // lookup-only repair is needed before the caller reaches its website.
    } else if (created.attached) {
      /* Joining a live browser must not navigate a tab another chat is using.
         The chat gets a tab of its own, so its pane has a page to show before
         its first script runs. */
      opened.targetId = await browserStep("cloud.open_tab", () => timeBrowserStartup(timings, "home", () => openCloudBrowserTab(created.endpoints.cdpUrl, CLOUD_BROWSER_START_URL)),
        target => ({ opened: typeof target === "string" })) ?? undefined;
    } else if (options?.captureImage) {
      const { captureCloudBrowserHomeImage } = await import("./browser-cloud-home.ts");
      // Only an owner viewer requests the neutral start-page image. Private
      // sign-in and agent startup never capture raw launch pages.
      initialImage = await browserStep("cloud.home_image", () => timeBrowserStartup(timings, "home_image", () => captureCloudBrowserHomeImage(created.endpoints.cdpUrl,
        undefined, undefined, options.imageTiming, opened)), image => ({ captured: typeof image === "string", outcome: options.imageTiming?.outcome,
        tab_opened: opened.targetId !== undefined }));
    } else {
      await browserStep("cloud.open_home", () => timeBrowserStartup(timings, "home", () => openCloudBrowserHome(created.endpoints.cdpUrl, CLOUD_BROWSER_START_URL, undefined, undefined, opened)),
        () => ({ tab_opened: opened.targetId !== undefined }));
    }
    /* The start page is the starter chat's first tab. */
    if (opened.targetId !== undefined && created.browser.personEpoch !== null) {
      await recordCloudBrowserTab(orgId, sessionId, created.browser.personEpoch, opened.targetId).catch(browserSwallowed("cloud.record_tab", undefined));
    }
  }
  const restored = await reopenRecoveredPage(created.browser, created.endpoints, frozenBrowserPage, options?.verifyResponsive);
  if (restored) initialImage = null; // The neutral launch image no longer describes the page.
  const openedTargetId = options?.initialPage
    ? await openRequestedBrowserPage(created.browser, created.endpoints, options.initialPage, operationToken) : undefined;
  if (!options?.initialPage) {
    await ensureRecordedBrowserTab(created.browser, created.endpoints);
    if (isNew) await restoreCloudBrowserPage(created.browser, created.endpoints, timings);
  }
  browserEvent(isNew ? "cloud.ready_new" : "cloud.ready_joined", { generation: created.browser.generation,
    provider_browser_id: created.browser.browserId, person_epoch: created.browser.personEpoch, attached: created.attached,
    replaced_reason: replaced ?? undefined, provider_timeout_at: created.browser.providerTimeoutAt?.toISOString() });
  return {
    browser: created.browser,
    endpoints: created.endpoints,
    created: isNew,
    ...(openedTargetId === undefined ? {} : { openedTargetId }),
    ...(initialImage === null ? {} : { initialImage }),
    ...(replaced === "unresponsive" ? { replacedUnresponsive: true as const } : {}),
    ...(replaced === "unresponsive" ? { recovery: { state: "restarted" as const, scope: "browser" as const,
      ...(frozenBrowserPage === undefined ? {} : { page: frozenBrowserPage }), ...(restored ? { restored } : {}) } } : {}),
    ...(replaced === "unresponsive" && frozenBrowserPage !== undefined ? { frozenPage: frozenBrowserPage } : {})
  };
}

/* Why this session's cloud browser egress is dead, when the provider itself
   knows. A browser row can keep an active tunnel after the provider account is
   out of credit, because credit is only checked at creation: the provider then
   still reports the browser alive while every navigation dies inside it. The
   provider answer only ever explains its side; null means nothing provider-side
   was found to blame. */
export async function cloudBrowserEgressReason(
  orgId: string,
  sessionId: string,
  inspect: (secret: string, browserId: string) => Promise<InspectBrowserResult>
    = (secret, browserId) => client().getBrowser(secret, browserId, { deadline: deadline() }),
  sessionBrowser: (org: string, session: string) => Promise<{ browserId: string | null } | null> = cloudBrowser,
  inspectCredits: (secret: string) => Promise<AccountCreditsResult | null>
    = async secret => await client().getAccountCredits?.(secret, { deadline: deadline() }) ?? null
): Promise<string | null> {
  const browser = await sessionBrowser(orgId, sessionId).catch(browserSwallowed("cloud.session_browser_read", null));
  if (browser?.browserId == null) return null;
  const result = await inspect(cloudBrowserSecret(), browser.browserId).catch(browserSwallowed("provider.get_browser", null));
  /* Only a durable provider answer can explain a dead tunnel: a rate limit
     or a 5xx hiccup on the control API says nothing about the browser's
     egress, so retryable failures are no answer at all. */
  if (result === null) return null;
  if (result.ok) {
    const credits = await inspectCredits(cloudBrowserSecret()).catch(browserSwallowed("provider.account_credits", null));
    return credits?.ok && credits.balanceUsd <= 0
      ? failureMessage({ ok: false, code: "provider_insufficient_credits", retryable: false }) : null;
  }
  if (result.retryable) return null;
  if (result.code === "provider_not_found") {
    return "The cloud browser session no longer exists at the provider.";
  }
  return failureMessage(result);
}

/**
 * The provider's hosted live page for the console pane, while the browser is
 * inside its provider deadline, with the address the pane drives the browser
 * at directly. Both are the same bearer credential the live page already
 * carries, handed only to the chat's owner, never stored.
 */
export function cloudBrowserLiveView(
  orgId: string,
  sessionId: string,
  engaged = false
): Promise<{ url: string | null; expiresAt: string | null; controlUrl: string | null; generation?: number; recoverable?: true } | null> {
  /* The pane polls this, so only a change in why the browser is hidden is
     recorded, never each poll. */
  return cloudBrowserLiveViewUntraced(orgId, sessionId, engaged, reason => {
    if (liveViewHidden.get(sessionId) === reason) return;
    if (liveViewHidden.size >= 1_024) liveViewHidden.delete(liveViewHidden.keys().next().value!);
    liveViewHidden.set(sessionId, reason);
    browserEvent("cloud.live_view_hidden", { reason, engaged }, { orgId, sessionId });
  }).then(view => {
    if (view !== null && view.recoverable !== true) liveViewHidden.delete(sessionId);
    return view;
  });
}

const liveViewHidden = new Map<string, string>();

async function cloudBrowserLiveViewUntraced(
  orgId: string,
  sessionId: string,
  engaged: boolean,
  hidden: (reason: string) => void
): Promise<{ url: string | null; expiresAt: string | null; controlUrl: string | null; generation?: number; recoverable?: true } | null> {
  const browser = await activeCloudBrowser(orgId, sessionId);
  if (browser === null || browser.browserId === null) { hidden("no_browser"); return null; }
  if (browser.privateLogin !== true) { hidden("not_private"); return null; }
  if (browser.memberKey === null) {
    hidden("ownerless_stopped");
    await stopCloudBrowser(orgId, sessionId, browser);
    return null;
  }
  /* The row lingers after the provider's own timeout until the next drive
     replaces it, so a browser past its deadline has no live page to show. */
  if (browser.providerTimeoutAt !== null && browser.providerTimeoutAt.getTime() <= Date.now()) { hidden("provider_deadline_passed"); return null; }
  /* A person driving the live browser is the activity the idle sweep is
     meant to catch the absence of: a browser nobody touches is the one that
     should stop, and one somebody is typing into must not die mid-entry.
     Merely reading the pane does not count, or leaving it open would keep
     the browser billing until the provider's own deadline, which still caps
     the life. */
  if (engaged) await touchCloudBrowser(orgId, sessionId, browser.generation);
  if (!await cloudBrowserProfileAdmitted(browser)) {
    browserEvent("cloud.profile_not_admitted", { generation: browser.generation, provider_browser_id: browser.browserId });
    hidden("profile_unavailable");
    return null;
  }
  const found = await lookupCloudBrowserEndpoints(browser.orgId, browser.sessionId, browser.browserId)
    .catch(browserSwallowed("cloud.endpoints", null));
  if (found === null) { hidden("endpoints_unavailable"); return null; }
  const expiresAt = browser.providerTimeoutAt === null ? null : browser.providerTimeoutAt.toISOString();
  if ("gone" in found) {
    hidden(found.gone);
    return { url: null, expiresAt, controlUrl: null, recoverable: true };
  }
  const { endpoints } = found;
  return {
    url: endpoints.liveUrl,
    generation: browser.personEpoch ?? browser.generation,
    expiresAt,
    controlUrl: cloudBrowserControlUrl(endpoints),
    ...(endpoints.cdpUrl === null && endpoints.liveUrl === null ? { recoverable: true as const } : {})
  };
}

export async function noteCloudBrowserUse(orgId: string, sessionId: string): Promise<void> {
  const browser = await activeCloudBrowser(orgId, sessionId);
  if (browser !== null) await touchCloudBrowser(orgId, sessionId, browser.generation);
}

/**
 * The address the pane opens its own control channel to for a live browser.
 * The provider may answer either the websocket form or the http form of it.
 */
export function cloudBrowserControlUrl(endpoints: CloudBrowserEndpoints): string | null {
  return endpoints.cdpUrl === null ? null : endpoints.cdpUrl.replace(/^http/u, "ws");
}

export async function stopIdleCloudBrowsers(
  orgId: string,
  idleBefore = new Date(Date.now() - cloudBrowserIdleMinutes() * 60_000),
  onlySessionId?: string
): Promise<number> {
  if (!cloudBrowserConfigured()) return 0;
  let stopped = 0;
  const idle = await idleCloudBrowsers(orgId, idleBefore);
  for (const browser of onlySessionId === undefined ? idle : idle.filter(browser => browser.sessionId === onlySessionId)) {
    const outcome = await withBrowserTrace({
      scope: { orgId, sessionId: browser.sessionId, ...browserMemberRoute(browser.memberKey) },
      source: onlySessionId === undefined ? "sweep.idle_stop" : "lease.idle_stop",
      fields: { generation: browser.generation, provider_browser_id: browser.browserId, person_epoch: browser.personEpoch,
        last_used_at: browser.lastUsedAt?.toISOString(), idle_before: idleBefore.toISOString() }
    }, () => stopIdleCloudBrowser(orgId, browser, idleBefore));
    if (outcome === "stopped") stopped += 1;
  }
  if (onlySessionId !== undefined) return stopped;
  /* A shared browser with no chat attached, or past its provider deadline, has
     no chat left to stop it. */
  for (const abandoned of await abandonedCloudPersonBrowsers(orgId, new Date(Date.now() - 2 * 60_000))) {
    try {
      await withBrowserTrace({ scope: { orgId, ...browserMemberRoute(abandoned.memberKey) }, source: "sweep.abandoned_stop",
        fields: { person_epoch: abandoned.epoch } }, () => stopPersonBrowser(orgId, abandoned.memberKey, abandoned.epoch));
      stopped += 1;
    } catch (error) {
      console.warn("cloud browser abandoned stop failed", { orgId, cause: error });
    }
  }
  return stopped;
}

/** One idle browser's stop. The outcome says why a listed browser was left running. */
async function stopIdleCloudBrowser(orgId: string, browser: CloudBrowser, idleBefore: Date): Promise<"stopped" | "skipped"> {
  const skip = (reason: string): "skipped" => { browserEvent("sweep.idle_skipped", { reason }); return "skipped"; };
  const authority = browser.privateLogin && browser.memberKey ? await browserLoginSession(orgId, browser.sessionId, browser.memberKey) : null;
  const stopGeneration = authority?.stoppingGeneration ?? browser.generation;
  let closingToken: string | null = null;
  let leaving: { memberKey: string; epoch: number } | null = null;
  let finished = false;
  try {
    /* A live agent operation holds the browser's lease, and the sweep must
       not stop a browser out from under it. */
    if (browser.privateLogin && browser.memberKey && authority?.stoppingGeneration == null
        && authority && ["available", "verifying", "ready", "not_saved"].includes(authority.phase)) {
      closingToken = await claimBrowserLoginOperation(orgId, browser.sessionId, browser.memberKey, true);
      if (closingToken === null) return skip("operation_running");
    }
    /* Claim before calling the provider: a drive call that adopted this row
       since the listing, or a re-provision, makes the claim lose so the sweep
       cannot kill a browser that just came back to work. */
    const claimed = await claimIdleCloudBrowserStop(orgId, browser.sessionId, browser.generation, idleBefore, closingToken ?? undefined);
    if (claimed === null) return skip("claim_lost");
    /* The shared browser stops only when this was the last chat on it. A
       chat that leaves while others are attached just detaches. */
    const decision = claimed.memberKey !== null && claimed.personEpoch !== null
      ? await beginCloudPersonBrowserStop(orgId, claimed.memberKey, claimed.personEpoch, claimed.sessionId)
      : { last: true, browserId: claimed.browserId, attached: [] as CloudBrowser[] };
    if (decision.last && claimed.memberKey !== null && claimed.personEpoch !== null) {
      leaving = { memberKey: claimed.memberKey, epoch: claimed.personEpoch };
    }
    /* Other chats keep the browser, so only this chat's tabs go. Closing them
       must come before their records are dropped. */
    browserEvent("sweep.idle_decision", { last_chat: decision.last, attached_chats: decision.attached.length, provider_browser_id: decision.browserId });
    if (!decision.last) await closeSessionTabs(claimed);
    let stoppedAt = new Date();
    let providerFinishedAt: Date | undefined;
    if (decision.last && decision.browserId !== null) {
      let result = await client().stopBrowser(cloudBrowserSecret(), decision.browserId, { deadline: deadline() });
      if (!result.ok) {
        // A provider hiccup is retried once in place before the claim is released.
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        stoppedAt = new Date();
        result = await client().stopBrowser(cloudBrowserSecret(), decision.browserId, { deadline: deadline() });
      }
      if (!result.ok) {
        console.warn("cloud browser idle stop failed", { orgId, sessionId: claimed.sessionId, code: result.code });
        /* A released claim leaves the row tracked so the next sweep retries
           the same browser instead of admitting fresh work. */
        const released = await releaseIdleCloudBrowserStop(orgId, claimed.sessionId, claimed.generation).catch(browserSwallowed("cloud.release_idle_stop", false));
        if (!released) {
          console.warn("cloud browser idle stop lost its row; provider browser left to its lifetime cap", { orgId, browserId: decision.browserId });
        }
        return skip(released ? "provider_stop_failed_retry_next_sweep" : "provider_stop_failed_row_lost");
      }
      providerFinishedAt = result.finishedAt;
    }
    if (decision.last) await clearCloudBrowserTabs(orgId, claimed.sessionId);
    if (browser.privateLogin && browser.memberKey) {
      await markCloudBrowserStopped(orgId, browser.sessionId, claimed.generation, stopGeneration);
    }
    if (leaving !== null) {
      /* Stamped before the shared row is released, so a start that follows
         sees the stop and waits for its save. */
      await stampCloudProfileStop(orgId, claimed, providerFinishedAt ?? stoppedAt);
      await finishCloudPersonBrowserStop(orgId, leaving.memberKey, leaving.epoch);
      finished = true;
    }
    /* The claim bumped the generation the marks were written under, so the
       recording is sealed on the listing's generation, not the claimed row's. */
    await trackStoppedBrowserRecording(browser).catch(cause => {
      console.warn("cloud browser recording could not be tracked", { orgId, sessionId: claimed.sessionId, cause });
    });
    return "stopped";
  } catch (error) {
    // A fenced listing cannot stop the current browser or retain its lease.
    if (!(error instanceof BrowserGenerationFenced)) throw error;
    return skip("generation_fenced");
  } finally {
    /* A stop that did not finish frees the shared row so chats can attach again. */
    if (leaving !== null && !finished) await abortCloudPersonBrowserStop(orgId, leaving.memberKey, leaving.epoch).catch(browserSwallowed("cloud.abort_person_stop", false));
    if (closingToken !== null) {
      await releaseBrowserLoginOperation(orgId, browser.sessionId, browser.memberKey!, closingToken).catch(browserSwallowed("cloud.release_login_operation", undefined));
    }
  }
}

/**
 * The tab filter of one chat's relay. It starts from the tabs the chat already
 * owns in the shared browser, and records each tab the chat opens or closes, so
 * a chat finds its page again on its next script call and never sees another
 * chat's.
 */
export async function cloudBrowserTabFilter(browser: CloudBrowser): Promise<CloudTabFilter> {
  if (browser.personEpoch === null) throw new Error("This browser is not shared, so it has no tabs to filter.");
  const epoch = browser.personEpoch;
  return new CloudTabFilter({
    ownedTargetIds: await cloudBrowserTabs(browser.orgId, browser.sessionId, epoch),
    startUrl: CLOUD_BROWSER_START_URL,
    onTargetOpened: targetId => recordCloudBrowserTab(browser.orgId, browser.sessionId, epoch, targetId),
    onTargetClosed: targetId => removeCloudBrowserTab(browser.orgId, browser.sessionId, targetId)
  });
}

/**
 * Closes the tabs a chat owns when it leaves a browser that stays up for other
 * chats. Best effort: a tab that is already gone, or a provider that does not
 * answer, leaves the browser as it is, and the chat's ownership rows are
 * cleared either way.
 */
/**
 * Closes the tabs this chat owned when it left, and drops exactly those
 * records. A tab the chat opens after the list is read is not touched.
 */
async function closeSessionTabs(browser: CloudBrowser): Promise<void> {
  if (browser.personEpoch === null) return;
  const epoch = browser.personEpoch;
  const tabs = [...await cloudBrowserTabs(browser.orgId, browser.sessionId, epoch).catch(browserSwallowed("cloud.tabs_read", [] as string[])),
    ...await retiredCloudBrowserTabs(browser.orgId, browser.sessionId, epoch).catch(browserSwallowed("cloud.tabs_read", [] as string[]))];
  if (tabs.length === 0) return;
  const endpoints = await cloudBrowserEndpoints(browser).catch(browserSwallowed("cloud.endpoints", null));
  browserEvent("cloud.close_session_tabs", { tabs: tabs.length, endpoint_available: endpoints?.cdpUrl != null });
  if (endpoints?.cdpUrl != null) await closeCloudBrowserTabs(endpoints.cdpUrl, tabs).catch(browserSwallowed("cloud.close_tabs", undefined));
  for (const tab of tabs) await removeCloudBrowserTab(browser.orgId, browser.sessionId, tab).catch(browserSwallowed("cloud.remove_tab", undefined));
}

interface SessionStopFence { readonly stopGeneration: number }

/** The login-state fence of one chat's stop, taken before the provider is asked to stop anything. */
async function fenceSessionStop(orgId: string, browser: CloudBrowser, closingToken?: string): Promise<SessionStopFence | null> {
  const authority = browser.privateLogin && browser.memberKey ? await browserLoginSession(orgId, browser.sessionId, browser.memberKey) : null;
  // An idle retry advances the tenant row while retaining its original stop
  // generation. A stop generation above this observation belongs to a newer
  // provider browser and must not be fenced by this callback.
  const pendingStop = authority?.stoppingGeneration != null && authority.stoppingGeneration <= browser.generation
    ? authority.stoppingGeneration : null;
  if (browser.status === "stopped" && pendingStop === null) return null;
  const stopGeneration = pendingStop ?? browser.generation;
  if (browser.memberKey && (authority?.browserGeneration === browser.generation || pendingStop !== null)) {
    await fenceBrowserLoginGeneration(orgId, browser.sessionId, browser.memberKey, stopGeneration, closingToken);
  }
  return { stopGeneration };
}

export function stopCloudBrowser(
  orgId: string,
  sessionId: string,
  observed?: CloudBrowser,
  closingToken?: string,
  options: { onlyIfIdle?: boolean } = {}
): Promise<void> {
  if (!cloudBrowserConfigured()) return Promise.resolve();
  if (options.onlyIfIdle) return stopIdleCloudBrowsers(orgId, undefined, sessionId).then(() => undefined);
  return withBrowserTrace({ scope: { orgId, sessionId, ...browserMemberRoute(observed?.memberKey) }, source: "cloud.stop",
    fields: { generation: observed?.generation, provider_browser_id: observed?.browserId } },
  () => stopCloudBrowserUntraced(orgId, sessionId, observed, closingToken));
}

async function stopCloudBrowserUntraced(orgId: string, sessionId: string, observed?: CloudBrowser, closingToken?: string): Promise<void> {
  const browser = observed ?? await cloudBrowser(orgId, sessionId);
  if (browser === null) return;
  if (browser.orgId !== orgId || browser.sessionId !== sessionId) throw new Error("cloud browser ownership changed");
  const fence = await fenceSessionStop(orgId, browser, closingToken);
  if (fence === null) { browserEvent("cloud.stop_skipped", { reason: "already_stopped" }); return; }
  let leaving: { memberKey: string; epoch: number } | null = null;
  let finished = false;
  try {
    let stopsProvider = true;
    let providerBrowserId = browser.browserId;
    if (browser.memberKey !== null && browser.personEpoch !== null) {
      const decision = await beginCloudPersonBrowserStop(orgId, browser.memberKey, browser.personEpoch, sessionId);
      stopsProvider = decision.last;
      providerBrowserId = decision.browserId;
      if (decision.last) leaving = { memberKey: browser.memberKey, epoch: browser.personEpoch };
      browserEvent("cloud.stop_decision", { last_chat: decision.last, attached_chats: decision.attached.length, provider_browser_id: decision.browserId });
    }
    const stoppedAt = new Date();
    let providerFinishedAt: Date | undefined;
    if (stopsProvider && providerBrowserId !== null) {
      const result = await client().stopBrowser(cloudBrowserSecret(), providerBrowserId, { deadline: deadline() });
      if (!result.ok) {
        console.warn("cloud browser stop failed", { orgId, sessionId, code: result.code });
        throw new Error("Cloud browser stop could not be confirmed. It may still be running; try closing it again.");
      }
      providerFinishedAt = result.finishedAt;
    } else if (!stopsProvider) {
      /* Other chats keep the browser, so only this chat's tabs go. */
      await closeSessionTabs(browser);
    }
    await markCloudBrowserStopped(orgId, sessionId, browser.generation, fence.stopGeneration);
    if (leaving !== null) {
      await stampCloudProfileStop(orgId, browser, providerFinishedAt ?? stoppedAt);
      await finishCloudPersonBrowserStop(orgId, leaving.memberKey, leaving.epoch);
      finished = true;
    }
    await trackStoppedBrowserRecording(browser).catch(cause => {
      console.warn("cloud browser recording could not be tracked", { orgId, sessionId, cause });
    });
  } finally {
    if (leaving !== null && !finished) await abortCloudPersonBrowserStop(orgId, leaving.memberKey, leaving.epoch).catch(browserSwallowed("cloud.abort_person_stop", false));
  }
}

/**
 * Stops the member's whole shared browser for every attached chat: a restart
 * before the provider deadline, a departure, or a browser nobody is attached
 * to. Each attached chat is fenced first, then the provider stops the browser,
 * then each chat's row is marked stopped. A chat that returns later attaches to
 * a new browser. The profile save is confirmed by the stop stamp.
 */
export function stopPersonBrowser(orgId: string, memberKey: string, epoch: number, own?: { sessionId: string; closingToken: string },
  options: { forgetPages?: boolean } = {}): Promise<void> {
  if (!cloudBrowserConfigured()) return Promise.resolve();
  return withBrowserTrace({ scope: { orgId, ...browserMemberRoute(memberKey) }, source: "cloud.stop_person", fields: { person_epoch: epoch } },
    () => stopPersonBrowserUntraced(orgId, memberKey, epoch, own, options.forgetPages === true));
}

/**
 * `own` is the chat whose operation drives this restart and holds a lease on
 * its sign-in state. The fence leaves that one lease standing, as a chat's own
 * stop does, so the operation can finish opening the replacement.
 */
async function stopPersonBrowserUntraced(orgId: string, memberKey: string, epoch: number, own: { sessionId: string; closingToken: string } | undefined, forgetPages: boolean): Promise<void> {
  const decision = await beginCloudPersonBrowserStop(orgId, memberKey, epoch, null, true);
  browserEvent("cloud.stop_person_decision", { last_chat: decision.last, attached_chats: decision.attached.length, provider_browser_id: decision.browserId });
  if (!decision.last) return;
  let finished = false;
  try {
    const fences = new Map<string, SessionStopFence>();
    for (const attached of decision.attached) {
      const fence = await fenceSessionStop(orgId, attached, own?.sessionId === attached.sessionId ? own.closingToken : undefined);
      if (fence !== null) fences.set(attached.sessionId, fence);
    }
    const stoppedAt = new Date();
    let providerFinishedAt: Date | undefined;
    if (decision.browserId !== null) {
      const result = await client().stopBrowser(cloudBrowserSecret(), decision.browserId, { deadline: deadline() });
      if (!result.ok) {
        console.warn("cloud browser stop failed", { orgId, code: result.code });
        throw new Error("Cloud browser stop could not be confirmed. It may still be running; try closing it again.");
      }
      providerFinishedAt = result.finishedAt;
    }
    for (const attached of decision.attached) {
      const fence = fences.get(attached.sessionId);
      if (fence !== undefined) await markCloudBrowserStopped(orgId, attached.sessionId, attached.generation, fence.stopGeneration);
    }
    /* Every attached row is stopped, so a late save from a call on this browser cannot land, and the shared row is
       still stopping, so no chat can start a replacement and restore a page yet. This is the only moment the
       pages can be forgotten for good. */
    if (forgetPages) await clearCloudBrowserResumeUrls(orgId, memberKey, epoch);
    const profile = await cloudBrowserProfile(orgId, memberKey).catch(browserSwallowed("cloud.profile_read", null));
    if (profile?.providerProfileId != null) {
      await markCloudBrowserProfileStopped(orgId, memberKey, profile.providerProfileId, providerFinishedAt ?? stoppedAt).catch(cause => {
        console.warn("cloud browser profile stop marker could not be stamped", { orgId, memberKey, cause });
      });
    }
    await finishCloudPersonBrowserStop(orgId, memberKey, epoch);
    finished = true;
  } finally {
    if (!finished) await abortCloudPersonBrowserStop(orgId, memberKey, epoch).catch(browserSwallowed("cloud.abort_person_stop", false));
  }
}

/**
 * Records that the member's profile has a save in flight so the next provision
 * on any session sharing it waits for the save to land. Best-effort only: a
 * failed stamp just reverts the next provision to the pre-wait behaviour, so
 * it logs and never fails the stop. A browser bound to an older provider
 * profile is skipped by the marker's own fence, so a rotated profile row
 * cannot inherit a stale stop time.
 */
async function stampCloudProfileStop(orgId: string, browser: CloudBrowser, finishedAt?: Date): Promise<boolean> {
  if (browser.profileId === null || browser.memberKey === null) return false;
  return markCloudBrowserProfileStopped(orgId, browser.memberKey, browser.profileId, finishedAt).catch(cause => {
    console.warn("cloud browser profile stop marker could not be stamped", { orgId, memberKey: browser.memberKey, cause });
    return false;
  });
}

/**
 * A stopped browser leaves a pending recording row under the generation it ran
 * at, before the next provision reuses the live row. The provider keeps the
 * video keyed by its own browser id, which is sealed here because the recycled
 * row will lose it.
 */
async function trackStoppedBrowserRecording(browser: CloudBrowser): Promise<void> {
  if (browser.privateLogin === true) return;
  if (browser.browserId === null) return;
  await trackCloudBrowserRecording({
    orgId: browser.orgId,
    sessionId: browser.sessionId,
    generation: browser.generation,
    browserId: browser.browserId,
    startedAt: browser.createdAt
  });
}

/**
 * Flags a moment on the running browser's recording, offset into the provider
 * video's timeline from the row's provision time. Null when this session has
 * no live cloud browser to mark.
 */
export async function cloudBrowserMark(
  orgId: string,
  sessionId: string,
  label: string
): Promise<{ atSeconds: number } | null> {
  const browser = await activeCloudBrowser(orgId, sessionId);
  if (browser === null || browser.privateLogin === true) return null;
  const atSeconds = Math.max(0, (Date.now() - browser.createdAt.getTime()) / 1000);
  await recordCloudBrowserMark({
    orgId,
    sessionId,
    generation: browser.generation,
    offsetSeconds: atSeconds,
    label
  });
  return { atSeconds };
}

export interface CloudBrowserRecordingView {
  readonly url: string;
  readonly marks: readonly CloudBrowserMark[];
  /* Which stopped browser this replay belongs to, so a viewer can tell it
     apart from the recording of the browser before it. */
  readonly generation: number;
}

/** Private cloud browsers never expose a recording, including old stored recordings. */
export async function cloudBrowserRecordingView(
  _orgId: string,
  _sessionId: string
): Promise<CloudBrowserRecordingView | "pending" | null> {
  return null;
}

/**
 * Removes a departed member's cloud browser and profile. The profile is marked
 * departing first, so no chat or automation can start or attach it meanwhile.
 * Then their shared browser is stopped and the provider confirms the stop, then
 * the provider profile is deleted. Each step reports "pending" until the
 * provider has confirmed it, so the membership event is delivered again. The
 * profile row is dropped last, so a member who rejoins starts with a new profile.
 */
export function retireMemberCloudBrowser(orgId: string, memberKey: string): Promise<"done" | "pending"> {
  if (!cloudBrowserConfigured()) return Promise.resolve("done");
  let reason = "done";
  return withBrowserTrace({ scope: { orgId }, source: "cloud.retire_member" }, async () => {
    const outcome = await retireMemberCloudBrowserUntraced(orgId, memberKey, why => { reason = why; });
    browserEvent("cloud.retire_member_result", { outcome, reason });
    return outcome;
  });
}

async function retireMemberCloudBrowserUntraced(orgId: string, memberKey: string, pending: (reason: string) => void): Promise<"done" | "pending"> {
  const profile = await markCloudBrowserProfileDeparting(orgId, memberKey);
  /* A browser another chat is starting settles first. It cannot attach the
     profile after the marker, and a later delivery stops what it finished. */
  const shared = await cloudPersonBrowser(orgId, memberKey);
  if (shared !== null && (shared.status === "creating" || shared.status === "stopping")) { pending(`shared_${shared.status}`); return "pending"; }
  try {
    if (shared !== null && shared.status === "active") await stopPersonBrowser(orgId, memberKey, shared.epoch);
    for (const browser of await privateCloudBrowsersForMember(orgId, memberKey)) {
      await stopCloudBrowser(orgId, browser.sessionId, browser);
    }
  } catch (cause) {
    console.warn("departed member browser stop is pending", { orgId, cause });
    browserSwallowed("cloud.retire_member_stop", undefined)(cause);
    pending("stop_failed");
    return "pending";
  }
  if (profile === null) return "done";
  if (profile.status === "provisioning") { pending("profile_provisioning"); return "pending"; }
  if (profile.providerProfileId !== null) {
    const removed = await client().deleteProfile?.(cloudBrowserSecret(), profile.providerProfileId, { deadline: deadline() })
      .catch(browserSwallowed("provider.delete_profile", null));
    if (removed === undefined || removed === null || !removed.ok) {
      console.warn("departed member profile delete is pending", { orgId, code: removed?.code ?? "provider_unavailable" });
      pending(`profile_delete_${removed?.code ?? "unavailable"}`);
      return "pending";
    }
  }
  await removeDepartedCloudBrowserProfile(orgId, memberKey);
  return "done";
}

/** A member who rejoined before cleanup finished keeps their profile. */
export async function cancelMemberCloudBrowserRetirement(orgId: string, memberKey: string): Promise<void> {
  await clearCloudBrowserProfileDeparting(orgId, memberKey);
}
