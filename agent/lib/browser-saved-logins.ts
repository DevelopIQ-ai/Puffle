import { createHash, randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { getDomain } from "tldts";
import * as memory from "@puffle/memory";
import { browserLoginOwnerMatches } from "./browser-login-owner.ts";
import { signupFormExpression, SIGNUP_OUTCOMES, type SignupFormSelection, type SignupOutcome } from "./browser-signup-form.ts";
import * as cloudBrowser from "./browser-cloud.ts";
import { cookieCdp } from "./browser-cookie-cdp.ts";
import { watchBrowserNetwork, withBrowserCdpSession, type BrowserNetworkActivity } from "./browser-cdp-session.ts";
import { captureCloudBrowserCurrentImage } from "./browser-cloud-image.ts";
import { timeBrowserStartup, type BrowserImageTiming, type BrowserStartupStages } from "./browser-startup-timing.ts";
import { directAutomationComputerSessionId } from "./sandbox-scope.ts";
import { authorizeAutomationBrowser, authorizeAutomationOwner } from "./automation-run-auth.ts";
import { loginFormExpression, loginFormExpressionFor, signInLinkExpression, submitLoginFormExpression, privateLoginContinuationExpression, savedLoginFields, LOGIN_SUBMIT_OUTCOMES,
  captchaImageExpressionFor, type LoginFormSelection, type PrivateLoginContinuation, type PrivateLoginContinuationMode, type LoginForm, type LoginField,
  type LoginCredential, type LoginSubmitOutcome } from "./browser-login-form.ts";
import { bindPrivateOidcReturn, type BrowserAccountExpectation } from "./browser-login-oidc.ts";
import { browserEvent, browserSwallowed } from "./browser-trace.ts";
import { browserLoginTrace, classifyBrowserLoginFailure, type BrowserLoginFailureCode } from "./browser-login-telemetry.ts";
import { clearPasswordFields, passwordFieldHoldsValue } from "./browser-password-guard.ts";
import { SIGN_IN_CANCELLED } from "./browser-sign-in-cancelled.ts";
import { PRIVATE_INPUT_LABEL, fillPrivateExpression, listFieldsExpression, listedFields, privateSubmitExpression, reportPrivateInput } from "./model-led-sign-in.ts";
import { secretForms, secretMatcher } from "./secret-forms.ts";

/** Pauses between page and lease reads. Tests shorten them; a deployment never changes them. */
export const savedLoginTiming = {
  /** How often a call waiting on a short browser operation rereads the chat's lease. */
  leasePollMs: 1_000,
  /** The pause between reads while a sign-in page draws its form. */
  formPollMs: 400,
  /** How long a submitted signup form gets to react before it is checked. */
  signupSettleMs: 1_000,
  /** The pause between reads of a private sign-in step in a browser that was just opened. */
  continuationPollMs: 300
};

export interface SavedBrowserScope {
  orgId: string;
  sessionId: string;
  principalId: string;
  callId?: string;
  /** Verified interactive turn, set only for an explicit saved-password retry. */
  savedLoginRetryTurnId?: string;
  automationPrincipal?: unknown;
  automationReadOnly?: boolean;
}
interface SignupAttempt { generation: number; targetId: string; origin: string; formHash: string; callId: string }
interface Challenge extends BrowserAccountExpectation {
  confirmedForm?: { step: LoginForm["step"]; root?: LoginForm["root"] };
  formSelection?: { target: string; generation: number; origin: string; selection?: LoginFormSelection; root?: LoginForm["root"] };
  signup?: SignupAttempt | SignupAttempt[];
  accountPageUrl?: string;
  modelManaged?: true;
  modelManagedCallId?: string;
  submittedFormFingerprint?: string;
  confirmedSubmissionRevision?: number;
  confirmedSubmissionFingerprint?: string;
  recovery?: { origin: string; oidc?: LoginForm["oidc"] };
  savedLoginRetryTurnId?: string;
  rejectedFormFingerprint?: string;
}

function selectedFormExpression(state: memory.BrowserLoginSession): string {
  const expected: Challenge | undefined = state.challenge ? JSON.parse(state.challenge) : undefined;
  const bound = expected?.formSelection;
  const confirmed = expected?.confirmedForm;
  const followup = state.phase === "private" && expected?.confirmedSubmissionRevision === state.revision
    && expected.confirmedSubmissionFingerprint === expected.submittedFormFingerprint && confirmed?.root !== undefined
    && ["email", "password", "email_password", "fields"].includes(confirmed.step);
  return bound && bound.target === state.selectedTarget && bound.generation === state.browserGeneration
    ? loginFormExpressionFor(bound.selection, bound.origin, followup ? confirmed.root : bound.root,
      followup ? confirmed.step === "email" ? ["password", "code"] : ["code"] : []) : loginFormExpression;
}

function bindSelectedForm(expected: Challenge, state: memory.BrowserLoginSession, form: LoginForm) {
  const bound = expected.formSelection;
  if (form.root && bound?.target === state.selectedTarget && bound.generation === state.browserGeneration) {
    expected.formSelection = { ...bound, root: form.root, selection: form.selection };
  }
}

function selectedForm(state: memory.BrowserLoginSession): LoginFormSelection | undefined {
  const bound = state.challenge ? (JSON.parse(state.challenge) as Challenge).formSelection : undefined;
  return bound && bound.target === state.selectedTarget && bound.generation === state.browserGeneration ? bound.selection : undefined;
}
export class BrowserGenerationFenced extends Error {}
export class BrowserOperationUnavailable extends Error {}
/**
 * The owner's browser cannot open yet, for a reason that clears by itself: a
 * cancelled task still stopping, or a sign-in browser still starting. The pane
 * keeps waiting and asks again instead of reporting a failure.
 */
export type BrowserOpenPendingCode = "cancel_finishing" | "sign_in_starting" | "sign_in_changed";
export class BrowserOpenPending extends Error {
  constructor(readonly code: BrowserOpenPendingCode, message: string) {
    super(message);
    this.name = "BrowserOpenPending";
  }
}
export interface SavedBrowserLoginView { phase: memory.BrowserLoginPhase; revision: number; resumeRevision?: number; modelManaged?: true; website: string | null; account: string | null; message: string; cancellationPending: boolean; reuseUnsupported?: boolean; restoring?: true; restoreFailed?: true; restoreExpired?: true }

async function owner(scope: SavedBrowserScope) {
  const identity = await memory.sessionOwnerIdentity(scope.sessionId);
  if (identity?.tenantId !== scope.orgId) {
    throw new Error("Private browser ownership could not be verified.");
  }
  if (scope.automationPrincipal !== undefined) {
    const principal = scope.automationPrincipal as { principalId?: unknown; attributes?: Record<string, unknown> };
    const readOnly = scope.automationReadOnly === true && principal.attributes?.automationBrowserAuthorized === "false";
    if (scope.automationReadOnly === true && !readOnly) throw new Error("Private browser ownership could not be verified.");
    const authorization = readOnly
      ? await authorizeAutomationOwner(scope.orgId, scope.automationPrincipal)
      : await authorizeAutomationBrowser(scope.orgId, scope.automationPrincipal);
    const runId = principal.attributes?.runId;
    if (typeof principal.principalId !== "string" || typeof runId !== "string"
        || scope.sessionId !== directAutomationComputerSessionId(scope.orgId, runId)
        || identity.principalId !== principal.principalId
        || scope.principalId !== `clerk:${authorization.clerkUserId}`) {
      throw new Error("Private browser ownership could not be verified.");
    }
  } else if (!browserLoginOwnerMatches(identity, scope)) {
    throw new Error("Private browser ownership could not be verified.");
  }
  if (!await memory.browserLoginOwnerMembershipActive(scope.orgId, scope.principalId)) {
    throw new Error("Private browser access was withdrawn from this workspace.");
  }
  const tenant = await memory.getTenant(scope.orgId);
  if (!tenant) throw new Error("Private browser ownership could not be verified.");
  return tenant;
}

async function assertBrowserLease(scope: SavedBrowserScope, token: string): Promise<void> {
  await owner(scope);
  if (!await memory.browserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId, token)) throw new BrowserGenerationFenced("Browser operation was fenced.");
}

export async function assertSavedBrowserLease(scope: SavedBrowserScope, token: string): Promise<void> {
  await assertBrowserLease(scope, token);
}

/**
 * Runs `work` under the browser's operation lease. With `wait`, a competing
 * agent operation is waited out up to `wait.ms` instead of failing at once; a
 * private sign-in still fails at once.
 */
export async function withSavedBrowserLease<T>(scope: SavedBrowserScope, work: (token: string) => Promise<T>, closing = false, leaseSeconds?: number,
  wait?: { readonly ms: number; readonly signal?: AbortSignal }): Promise<T> {
  if (wait !== undefined && !closing) {
    const lease = await holdSavedBrowserLease(scope, leaseSeconds ?? DEFAULT_OPERATION_LEASE_SECONDS, wait.ms, wait.signal);
    if (!lease) throw new BrowserOperationUnavailable("The browser is paused or another operation is running.");
    try {
      const result = await work(lease.token);
      await assertSavedBrowserLease(scope, lease.token);
      return result;
    } finally {
      await lease.release();
    }
  }
  await owner(scope);
  const token = await memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, closing, leaseSeconds);
  if (!token) throw new BrowserOperationUnavailable("The browser is paused or another operation is running.");
  try {
    const result = await work(token);
    await assertSavedBrowserLease(scope, token);
    return result;
  } finally {
    await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token);
  }
}

/** The memory store's default operation lease. */
const DEFAULT_OPERATION_LEASE_SECONDS = 120;

/**
 * Holds the browser's operation lease while a script runs, so a private
 * sign-in cannot start under it. `release` is safe to call twice. Returns null
 * when a sign-in is in progress or another operation outlasts the wait.
 */
export async function holdSavedBrowserLease(scope: SavedBrowserScope, leaseSeconds: number, waitMs = 0, signal?: AbortSignal): Promise<{ readonly token: string; release(): Promise<void> } | null> {
  const deadline = Date.now() + waitMs;
  let token: string | null = null;
  while (!signal?.aborted) {
    await owner(scope);
    token = await memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, false, leaseSeconds);
    if (token) break;
    if (Date.now() >= deadline) return null;
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (!current || current.startupToken || current.cancellationPending || current.stoppingGeneration !== null
      || !["available", "verifying", "ready", "not_saved"].includes(current.phase)) return null;
    await delay(Math.min(savedLoginTiming.leasePollMs, Math.max(0, deadline - Date.now())), undefined,
      signal === undefined ? undefined : { signal }).catch(() => undefined);
    if (Date.now() >= deadline) return null;
  }
  if (!token) return null;
  const heldToken = token;
  let released = false;
  const lease = {
    token: heldToken,
    release: async () => {
      if (released) return;
      released = true;
      await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, heldToken).catch(browserSwallowed("login.release_operation", undefined));
    }
  };
  if (signal?.aborted) {
    await lease.release();
    return null;
  }
  return lease;
}

/**
 * Waits up to `waitMs` while a short browser operation, such as the pane's
 * browser check, holds this chat's lease. A sign-in can take minutes, so a
 * phase that blocks the lease returns at once. Claims nothing, and never throws.
 */
export async function waitForSavedBrowserLease(scope: SavedBrowserScope, waitMs: number, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !signal?.aborted) {
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId).catch(browserSwallowed("login.session_read", null));
    if (!current?.operationPending || current.startupToken || !["available", "verifying", "ready", "not_saved"].includes(current.phase)) return;
    await delay(Math.min(savedLoginTiming.leasePollMs, Math.max(0, deadline - Date.now())), undefined, signal === undefined ? undefined : { signal }).catch(() => undefined);
  }
}

function challenge(website: string, account: string): Challenge {
  const url = new URL(website);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/"
      || url.origin.length > 200 || !account.trim() || account.length > 200 || /[\u0000-\u001f]/u.test(account)) {
    throw new Error("A website origin and expected account are required.");
  }
  return { origin: url.origin, account: account.trim() };
}

const messages: Record<memory.BrowserLoginPhase, string> = {
  available: "No private sign-in is in progress.", private: "Sign in directly on the website. Agent browser calls are paused.",
  verifying: "Puffle is checking the website account.", checking: "Confirming the observed account.", ready: "Signed in. Your other chats have this login too.", not_saved: "Not confirmed. Sign in again to continue.",
  cancelled: "Sign-in cancelled. This task is stopped.", account_required: "The expected account could not be confirmed. Sign in to the required account before continuing."
};

export async function savedBrowserLoginView(scope: SavedBrowserScope): Promise<SavedBrowserLoginView> {
  await owner(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  const expected: Challenge | null = state?.challenge ? JSON.parse(state.challenge) : null;
  const phase = state?.phase ?? "available";
  const cancellationPending = state?.cancellationPending ?? false;
  return { phase, revision: state?.revision ?? 0, website: expected?.origin ?? null, account: expected?.account || null, cancellationPending,
    ...(expected?.modelManaged === true ? { modelManaged: true as const } : {}),
    ...(["verifying", "ready"].includes(phase) && state?.resumeRevision !== undefined ? { resumeRevision: state.resumeRevision } : {}),
    message: state?.stoppingGeneration != null ? "Browser stop is not yet confirmed. Browser work remains blocked; retry closing it."
      : phase === "cancelled" && cancellationPending ? "Sign-in cancelled. Task or browser cleanup is not yet confirmed. Browser work remains blocked; retry cancellation."
      : messages[phase] };
}

/** Another sign-in or browser operation holds this person's website, so a new one cannot start yet. */
export class PrivateLoginBusyError extends Error {
  constructor(readonly reason?: memory.BrowserLoginStartupRefusal) {
    super(`A browser operation is still running${reason === undefined ? "" : ` (${reason})`}.\nTry private sign-in again after it finishes.`);
    this.name = "PrivateLoginBusyError";
  }
}

/** A sign-in left open this long has no one typing into it: a card's token lasts five minutes. */
const ABANDONED_SIGN_IN_AFTER_MS = 10 * 60_000;

/**
 * Cancels the same person's sign-in to this website that another chat left
 * open, such as a card they closed without finishing. Only one chat can hold a
 * person's sign-in to a website, so an abandoned card would otherwise block
 * every later sign-in until its browser stopped. A sign-in someone may still be
 * typing into is left alone: it must have stood idle past the life of a card,
 * hold no operation, and still hold the intent the website records. Returns
 * true when it cancelled one.
 */
export async function releaseAbandonedPrivateLogin(scope: SavedBrowserScope, website: string): Promise<boolean> {
  const tenant = await owner(scope);
  const holder = await memory.pendingPrivateLoginSession(scope.orgId, scope.principalId, new URL(website).hostname);
  if (holder === null || holder.sessionId === scope.sessionId || holder.idleMs < ABANDONED_SIGN_IN_AFTER_MS) return false;
  const other: SavedBrowserScope = { orgId: scope.orgId, sessionId: holder.sessionId, principalId: scope.principalId };
  const state = await memory.browserLoginSession(other.orgId, other.sessionId, other.principalId);
  if (!state || !["private", "verifying"].includes(state.phase) || state.siteIntentToken !== holder.intentToken || state.operationPending || state.startupToken) return false;
  const revision = await memory.fenceBrowserLoginCancellation(other.orgId, other.sessionId, other.principalId,
    { revision: state.revision, intentToken: holder.intentToken, idleBefore: new Date(Date.now() - ABANDONED_SIGN_IN_AFTER_MS) });
  if (revision === null) return false;
  // The pending intent is this verified person's material. Its old consumer
  // can be an agent whose expired run can no longer authorize new browser work.
  await cleanupCancelledPrivateBrowserLogin(other, tenant.postgresUrl, revision);
  return true;
}

export async function startPrivateBrowserLogin(scope: SavedBrowserScope, website: string, account: string, expectedRevision?: number | null,
  selected?: { target: string; generation: number; oidc?: LoginForm["oidc"]; selection?: LoginFormSelection }): Promise<SavedBrowserLoginView> {
  await owner(scope);
  const expected = challenge(website, account);
  if (selected?.selection) expected.formSelection = { target: selected.target, generation: selected.generation, origin: expected.origin, selection: selected.selection };
  if (selected?.oidc) expected.oidc = selected.oidc;
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (expectedRevision !== undefined && (state?.revision ?? null) !== expectedRevision) throw new Error("Sign-in request was fenced.");
  if (!selected?.oidc && state && ["account_required", "not_saved", "cancelled"].includes(state.phase) && state.challenge) {
    // The bare identity origin may not host a login page. Retain the observed
    // application entry only when restarting this same required account.
    const required = JSON.parse(state.challenge) as Challenge;
    if (required.origin === expected.origin && required.account === expected.account && required.oidc) expected.oidc = required.oidc;
  }
  const site = new URL(expected.origin).hostname;
  /* The website's login lives in the browser profile, so no saved copy is carried into the sign-in. */
  const refusal: { reason?: memory.BrowserLoginStartupRefusal } = {};
  const startup = await memory.beginPrivateBrowserStartup(scope.orgId, scope.sessionId, scope.principalId,
    JSON.stringify(expected), state?.revision ?? 0, false, {}, {}, site, null, 0, true, refusal);
  if (!startup) throw new PrivateLoginBusyError(refusal.reason);
  try {
    await openPrivateTarget(scope, expected, startup, null, selected);
  } catch (error) {
    if ((await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId))?.phase === "cancelled") return savedBrowserLoginView(scope);
    await memory.finishPrivateBrowserLoginIntent(scope.orgId, scope.sessionId, scope.principalId, startup.token, "not_saved");
    throw error;
  }
  return savedBrowserLoginView(scope);
}

async function openPrivateTarget(scope: SavedBrowserScope, expected: Challenge, startup: { token: string; revision: number }, memberCountry: string | null = null,
  selected?: { target: string; generation: number }, failurePhase: "not_saved" | "account_required" = "not_saved") {
  let failed = false;
  const trace = browserLoginTrace();
  try {
    const ensure = () => cloudBrowser.ensureCloudBrowser(scope.orgId, scope.sessionId, scope.principalId, memberCountry);
    const opened = await (trace ? trace.time("open_target", ensure) : ensure());
    trace?.note({ browserReused: !opened.created, browserGeneration: opened.browser.generation });
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (current?.phase === "cancelled") return undefined;
    if (current?.phase !== "private" || current.revision !== startup.revision) throw new Error("Sign-in state changed.");
    let created: { targetId?: unknown } | null;
    if (selected) {
      if (opened.browser.generation !== selected.generation || !opened.endpoints.cdpUrl) throw new Error("Sign-in browser changed.");
      const tabs = await cookieCdp(opened.endpoints.cdpUrl, "Target.getTargets");
      const page = (tabs?.targetInfos as { targetId: string; type: string; url: string }[] | undefined)
        ?.find(page => page.targetId === selected.target && page.type === "page");
      trace?.note({ targetFound: page !== undefined, originMatches: page === undefined ? undefined : accountOriginMatches(expected, new URL(page.url).origin) });
      if (!page || !accountOriginMatches(expected, new URL(page.url).origin)) throw new Error("Sign-in website changed.");
      created = { targetId: selected.target };
    } else {
      created = opened.endpoints.cdpUrl === null ? null : await cookieCdp(opened.endpoints.cdpUrl, "Target.createTarget", { url: expected.oidc?.applicationOrigin ?? expected.origin, background: false });
    }
    if (typeof created?.targetId !== "string" || !await memory.selectBrowserLoginTarget(scope.orgId, scope.sessionId, scope.principalId, current.revision, opened.browser.generation, created.targetId)) throw new Error("The private sign-in browser could not be opened.");
    /* The browser is shared by all of this person's chats, so the sign-in page is
       recorded as this chat's tab. Without that, the chat's pane would not show
       the page the person has to sign in on. */
    if (opened.browser.personEpoch !== null) {
      await memory.recordCloudBrowserTab(scope.orgId, scope.sessionId, opened.browser.personEpoch, created.targetId).catch(browserSwallowed("cloud.record_tab", undefined));
    }
    return opened;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await memory.finishPrivateBrowserStartup(scope.orgId, scope.sessionId, scope.principalId, startup.token);
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (current?.phase === "cancelled") await cancelPrivateBrowserLogin(scope);
    else if (failed && current?.siteIntentToken) {
      await memory.finishPrivateBrowserLoginIntent(scope.orgId, scope.sessionId, scope.principalId, current.siteIntentToken, failurePhase);
    }
  }
}

/** Purposes a chosen button may never have. The same words the form detector refuses. */
const BLOCKED_PURPOSE = String.raw`delete|remove|reset|change|forgot|recover(?:y)?|subscribe|check[\s-]*out|purchase|payment|pay|authori[sz]e|grant|consent`;
const CONTROL_TEXT_SOURCE = String.raw`
const shown = element => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
const textOf = element => (element.innerText || element.value || element.getAttribute('aria-label') || element.title || '').replace(/\s+/g, ' ').trim();
const buttonsOf = () => [...document.querySelectorAll('button,[role="button"],input[type="submit"],input[type="button"]')].filter(shown);`;

/** The page's own visible links and buttons, bounded. Untrusted page data for the model to choose the next step from. */
const PAGE_LINKS_EXPRESSION = `(() => {${CONTROL_TEXT_SOURCE}
  // A link is passed whole or not at all: a shortened address can lose an OAuth query or a signed value.
  const seen = new Set(), links = [], choices = [];
  let size = 0;
  for (const anchor of document.querySelectorAll('a[href]')) {
    if (links.length >= 60 || size > 24000) break;
    const text = textOf(anchor).slice(0, 80);
    let target;
    try { target = new URL(anchor.getAttribute('href'), location.href); } catch { continue; }
    if (!shown(anchor) || !text || target.protocol !== 'https:' || target.href.length > 2048 || seen.has(text + target.href)) continue;
    seen.add(text + target.href);
    size += text.length + target.href.length;
    links.push({ text, url: target.href });
  }
  for (const button of buttonsOf()) {
    const text = textOf(button);
    if (text && text.length <= 60 && !choices.includes(text) && choices.length < 30) choices.push(text);
  }
  return { links, choices };
})()`;

/** Presses the one visible button whose own text is exactly the chosen text. Returns whether it pressed one. */
const pressChoiceExpression = (choice: string) => `(() => {${CONTROL_TEXT_SOURCE}
  // A sign-in method is pressed, never a button that pays, deletes, resets or grants something.
  if (/\\b(?:${BLOCKED_PURPOSE})\\b/i.test(${JSON.stringify(choice)})) return false;
  const wanted = ${JSON.stringify(choice)}.toLowerCase();
  const matches = buttonsOf().filter(button => textOf(button).toLowerCase() === wanted);
  if (matches.length !== 1) return false;
  matches[0].click();
  return true;
})()`;

/**
 * Opens a website page in this chat's own browser, with no script and no session
 * computer: in a new tab, or in a tab this chat already owns from an earlier step,
 * so a sign-in that crosses several screens continues where it is. A page with a
 * sign-in or sign-up form keeps its tab for the card. A page without one, such as
 * a landing page or a choice of sign-in methods, keeps its tab too and returns its
 * links and buttons, so the next step continues on that same tab.
 */
export async function openSignInPage(scope: SavedBrowserScope, request: { url?: string; targetId?: string; choice?: string },
  memberCountry: string | null = null, signal?: AbortSignal) {
  return withBrowserCdpSession(() => openSignInPageInSession(scope, request, memberCountry, signal), { reuseCurrent: true });
}

async function openSignInPageInSession(scope: SavedBrowserScope, request: { url?: string; targetId?: string; choice?: string },
  memberCountry: string | null = null, signal?: AbortSignal): Promise<{ targetId: string; origin: string; links?: { text: string; url: string }[]; choices?: string[] } | null> {
  await owner(scope);
  const { choice } = request;
  let requested: URL | undefined;
  if (request.url !== undefined) {
    try { requested = new URL(request.url); } catch { return null; }
    if (requested.protocol !== "https:" || requested.username || requested.password || request.url.length > 2_048) return null;
  }
  if (requested === undefined && (request.targetId === undefined || choice === undefined)) return null;
  // Nothing on the person's tabs moves while a private entry or another browser operation holds the browser:
  // the same lease the sign-in steps take, held while this navigates, presses a choice and reads the page.
  const claimed = await holdSavedBrowserLease(scope, 120, 15_000, signal);
  if (claimed === null) throw new BrowserOperationUnavailable("The private browser is paused or another operation is running.");
  let lease: string = claimed.token;
  // Only a tab this call opened is closed, and only when the call ends without handing it on. A tab from an
  // earlier step is the person's to keep.
  let opening: { cdpUrl: string; targetId: string } | null = null;
  let pageNetwork: BrowserNetworkActivity | null = null;
  let kept = false;
  try {
    // The lease goes with the start, so replacing a stopped browser keeps it instead of clearing it.
    const opened = await cloudBrowser.ensureCloudBrowser(scope.orgId, scope.sessionId, scope.principalId, memberCountry, lease, undefined,
      request.targetId === undefined && requested !== undefined ? { initialPage: { url: requested.href, signal } } : undefined);
    // A restart of the whole browser, or the idle sweep, still clears it. It is taken again only when nothing else holds it.
    if (!await memory.browserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId, lease)) {
      const renewed = await memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId);
      if (renewed === null) return null;
      lease = renewed;
    }
    const cdpUrl = opened.endpoints.cdpUrl;
    const personEpoch = opened.browser.personEpoch;
    if (cdpUrl === null || personEpoch === null) return null;
    // Each page action first confirms this lease still holds the same live browser. A browser replaced or
    // stopped while this waits, or a lease another step took over, is never acted on.
    const stillOurs = async () => await memory.browserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId, lease)
      && (await memory.activeCloudBrowser(scope.orgId, scope.sessionId))?.generation === opened.browser.generation;
    if (!await stillOurs()) return null;
    let targetId: string;
    if (request.targetId !== undefined) {
      // Only a tab this chat already owns continues, so a step can never act on another chat's tab.
      if (!(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, personEpoch)).includes(request.targetId)) return null;
      targetId = request.targetId;
      if (requested !== undefined) {
        if (!await stillOurs()) return null;
        const navigated = await cookieCdp(cdpUrl, "Page.navigate", { url: requested.href }, undefined, AbortSignal.timeout(10_000), targetId);
        if (!navigated || typeof navigated.errorText === "string") return null;
      }
    } else if (opened.openedTargetId !== undefined) {
      targetId = opened.openedTargetId;
      opening = { cdpUrl, targetId };
      if (!(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, personEpoch)).includes(targetId)) return null;
    } else {
      const created = await cookieCdp(cdpUrl, "Target.createTarget", { url: requested!.href, background: false }, undefined, AbortSignal.timeout(10_000));
      if (typeof created?.targetId !== "string") return null;
      targetId = created.targetId;
      opening = { cdpUrl, targetId };
      await memory.recordCloudBrowserTab(scope.orgId, scope.sessionId, personEpoch, targetId);
    }
    pageNetwork = await watchBrowserNetwork(cdpUrl, targetId, signal ?? AbortSignal.timeout(15_000));
    let hydrationChecked = false;
    // An app often draws its form a moment after the page loads, so wait for the form, not only the load.
    // A page that has loaded and still shows none after a few seconds is a page without one.
    let origin: string | null = null;
    let hasForm = false;
    let pressed = false;
    let pressedAt = 0;
    let shapeAtPress = "";
    let loadedAt: number | null = null;
    for (let deadline = Date.now() + 12_000; Date.now() < deadline && !signal?.aborted;) {
      const read = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: `document.readyState === 'loading' ? null : ({...(${loginFormExpression}), pageComplete: document.readyState === 'complete'})`, returnByValue: true },
        undefined, AbortSignal.timeout(5_000), targetId).catch(browserSwallowed("sign_in.open_page_read", null));
      const form = (read?.result as { value?: (LoginForm & { pageComplete?: boolean }) | null } | undefined)?.value;
      if (form && URL.canParse(form.origin)) {
        origin = form.origin;
        loadedAt ??= Date.now();
        // A page can show a default form beside the method the person chose, such as email and password beside
        // "Continue with phone", so a form counts only once that method is pressed and the page has moved on.
        const settled = choice === undefined || (pressed && (form.shape !== shapeAtPress || Date.now() - pressedAt > 2_000));
        if (form.step !== "browser" && settled) { hasForm = true; break; }
        // A loaded page may already be signed in. Return its evidence rather
        // than waiting four seconds solely for a login form to appear. A later
        // form is still inspected by the private card before any entry.
        if (choice === undefined && form.step === "browser" && form.pageComplete) {
          // A complete server document can still be replacing its controls.
          // Reuse bounded, target-only network readiness and reread the form;
          // do not hand the model selectors from the initial loading layout.
          if (pageNetwork && !hydrationChecked) {
            hydrationChecked = true;
            await pageNetwork.settle();
            continue;
          }
          break;
        }
        // A sign-in method the person chose, such as "Continue with email", is pressed once and the wait starts over.
        if (choice !== undefined && !pressed && await stillOurs()) {
          const clicked = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: pressChoiceExpression(choice), returnByValue: true },
            undefined, AbortSignal.timeout(5_000), targetId).catch(browserSwallowed("sign_in.open_page_choose", null));
          // A slow app may only be ready to press near the end of the wait, so the next step gets its own.
          if ((clicked?.result as { value?: unknown } | undefined)?.value === true) {
            pressed = true; pressedAt = loadedAt = Date.now(); shapeAtPress = form.shape; deadline = Math.max(deadline, loadedAt + 8_000);
          }
        }
        if (Date.now() - loadedAt > 4_000) break;
      }
      await delay(savedLoginTiming.formPollMs);
    }
    if (origin !== null && !hasForm) {
      const read = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: PAGE_LINKS_EXPRESSION, returnByValue: true },
        undefined, AbortSignal.timeout(5_000), targetId).catch(browserSwallowed("sign_in.open_page_links", null));
      const found = (read?.result as { value?: { links?: unknown; choices?: unknown } } | undefined)?.value;
      const links = Array.isArray(found?.links) ? found.links.filter((link): link is { text: string; url: string } =>
        typeof link?.text === "string" && typeof link?.url === "string" && link.text.length <= 80 && link.url.length <= 2_048 && link.url.startsWith("https://")).slice(0, 60) : [];
      const choices = Array.isArray(found?.choices) ? found.choices.filter((text): text is string => typeof text === "string" && text.length <= 60).slice(0, 30) : [];
      // The tab stays for the next step: a second choice of methods continues on it instead of starting over.
      if ((links.length > 0 || choices.length > 0) && !signal?.aborted && await stillOurs()) {
        kept = true;
        return { targetId, origin, links, choices };
      }
    }
    // A slow page keeps loading after this wait. Its address is not evidence
    // of a credential form. Keep the guarded page-read path until one was seen.
    if (origin === null) {
      const targets = await cookieCdp(cdpUrl, "Target.getTargets", undefined, undefined, AbortSignal.timeout(5_000)).catch(browserSwallowed("sign_in.open_page_targets", null));
      const page = (targets?.targetInfos as { targetId: string; url: string }[] | undefined)?.find(info => info.targetId === targetId);
      if (page && URL.canParse(page.url)) origin = new URL(page.url).origin;
    }
    if (signal?.aborted || origin === null || !origin.startsWith("https://") || !await stillOurs()) return null;
    kept = true;
    return hasForm ? { targetId, origin } : { targetId, origin, links: [], choices: [] };
  } finally {
    pageNetwork?.close();
    if (opening !== null && !kept) {
      const { cdpUrl, targetId } = opening;
      await cookieCdp(cdpUrl, "Target.closeTarget", { targetId }, undefined, AbortSignal.timeout(5_000)).catch(browserSwallowed("sign_in.open_page_close", null));
    }
    if (lease === claimed.token) await claimed.release();
    else await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, lease);
  }
}

async function endpoint(scope: SavedBrowserScope): Promise<string> {
  const browser = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (browser?.memberKey !== scope.principalId || browser.privateLogin !== true) throw new Error("The private browser is unavailable.");
  const endpoints = await cloudBrowser.cloudBrowserEndpoints(browser);
  if (!endpoints?.cdpUrl) throw new Error("The private browser is unavailable.");
  return endpoints.cdpUrl;
}

/**
 * Records this chat's own tab on a login wall as the page the sign-in card and a
 * saved login work on. Only a tab the chat owns and that sits on the website's
 * origin qualifies, so a card can never act on another chat's tab. Returns
 * false when no such tab exists or the sign-in is busy.
 */
export async function selectSignInTab(scope: SavedBrowserScope, origin: string, targetId: string | undefined, selection?: LoginFormSelection): Promise<boolean> {
  await owner(scope);
  const unavailable = (reason: string) => { browserEvent("sign_in.target_unavailable", { reason }); return false; };
  if (!targetId) return unavailable("target_required");
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (!active || active.memberKey !== scope.principalId || active.personEpoch === null) return unavailable("browser_owner_unavailable");
  const cdpUrl = await endpoint(scope);
  const owned = new Set(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch));
  const targets = await cookieCdp(cdpUrl, "Target.getTargets");
  const pages = ((targets?.targetInfos as { targetId: string; type: string; url: string }[] | undefined) ?? [])
    .filter(page => page.type === "page" && owned.has(page.targetId));
  // Provider enumeration is not creation order. Old error pages can retain the
  // same URL, so only the harness tab that observed the login wall is eligible.
  const page = pages.find(candidate => {
    if (candidate.targetId !== targetId) return false;
    try { return new URL(candidate.url).origin === origin; } catch { return false; }
  });
  if (page === undefined) return unavailable("owned_target_or_origin_changed");
  const token = await memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId);
  if (token === null) throw new Error("The private browser is paused or another operation is running.");
  try {
    const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    const expected: Challenge | null = state?.phase === "verifying" && state.challenge ? JSON.parse(state.challenge) : null;
    if (expected && !accountOriginMatches(expected, origin)) return unavailable("challenge_origin_changed");
    if (selection) {
      const read = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: loginFormExpressionFor(selection, origin), returnByValue: true },
        undefined, AbortSignal.timeout(10_000), page.targetId);
      const form = (read?.result as { value?: LoginForm } | undefined)?.value;
      if (!form || form.origin !== origin || form.step === "browser" || !form.selection) return unavailable("selected_form_unavailable");
    }
    if (!state || !await memory.selectBrowserLoginTarget(scope.orgId, scope.sessionId, scope.principalId,
      state.revision, active.generation, page.targetId, token)) return unavailable("state_fenced");
    const formSelection = selection ? { target: page.targetId, generation: active.generation, origin, selection } : undefined;
    if (expected) {
      delete expected.confirmedSubmissionRevision;
      if (formSelection) expected.formSelection = formSelection;
      else if (expected.formSelection?.target !== page.targetId || expected.formSelection?.generation !== active.generation) delete expected.formSelection;
      return memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "private", JSON.stringify(expected), state.revision, token);
    }
    // An explicit request on a freshly inspected sign-in tab starts a new
    // entry. The previous ready revision must not hide the card or its fields.
    if (state.phase === "ready" || formSelection) return memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
      state.phase === "ready" ? "account_required" : state.phase, JSON.stringify({ origin, account: "", ...(formSelection ? { formSelection } : {}) }), state.revision, token);
    return true;
  } finally {
    await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token);
  }
}

const SIGNUP_SECRET_LABEL = "Generated signup password";

/** Uses the private credential boundary, never the model's script VM. A click is not account confirmation. */
export async function submitPrivateBrowserSignup(scope: SavedBrowserScope,
  input: SignupFormSelection & { targetId: string; mode: "submit" | "check"; passwordLength: number }, signal?: AbortSignal) {
  let dispatched = false;
  const result = (outcome: SignupOutcome | "unavailable", unknown = false) => ({
    ok: outcome === "page_changed",
    code: `signup_${outcome}`,
    browserOutcomeUnknown: unknown || outcome === "waiting" || outcome === "submitted",
    passwordSaved: false,
    modelInstruction: outcome === "page_changed"
      ? "The signup page changed or cleared its password fields. This is not proof the account exists. Inspect the website and verify the intended account before claiming success or continuing. The generated password was not saved for future sign-ins."
      : outcome === "validation_failed" || outcome === "not_enabled"
      ? "The signup was rejected or its submit stayed disabled. Trusted cleanup removed only known generated passwords. Inspect the website's non-secret validation errors and correct the form before another signup submission. Do not claim the account was created."
      : outcome === "private_input_required" || outcome === "form_unavailable"
      ? "This form could not be safely submitted or checked. Do not read, overwrite or clear an existing password. Ask the person to finish private entry on this website tab, or inspect a fresh empty signup form. A password guard refusal does not prove the visible form is ready."
      : "Signup is not confirmed. Do not resubmit or claim success. Use sign_up mode check on this same form to check safely without reading passwords. Do not claim a visible form is ready merely because a password field is filled."
  });
  try {
    return await withBrowserCdpSession(() => withSavedBrowserLease(scope, async token => {
      const origin = new URL(input.website);
      if (origin.protocol !== "https:" || origin.origin !== input.website || origin.username || origin.password
        || !Number.isInteger(input.passwordLength) || input.passwordLength < 16 || input.passwordLength > 128) return result("form_unavailable");
      const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      if (state && !["available", "ready"].includes(state.phase)) return result("private_input_required");
      const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
      if (!active || active.memberKey !== scope.principalId || active.personEpoch === null) return result("unavailable");
      if (!scope.callId) return result("unavailable");
      const formHash = createHash("sha256").update(JSON.stringify([
        input.website, input.formSelector, input.passwordSelector, input.confirmationSelector, input.submitSelector
      ])).digest("hex");
      const expected: Challenge = state?.challenge ? JSON.parse(state.challenge) : { origin: input.website, account: "" };
      let revision = state?.revision ?? 0;
      const attempts = (Array.isArray(expected.signup) ? expected.signup : expected.signup ? [expected.signup] : [])
        .filter(attempt => attempt.generation === active.generation);
      const pending = attempts.find(attempt => attempt.origin === input.website);
      if (input.mode === "submit" && pending) return result("waiting");
      if (input.mode === "check" && (!pending || pending.targetId !== input.targetId
        || pending.origin !== input.website || pending.formHash !== formHash)) return result("form_unavailable");
      const label = `${SIGNUP_SECRET_LABEL} ${createHash("sha256").update(pending?.callId ?? scope.callId).digest("hex").slice(0, 16)}`;
      const cdpUrl = await endpoint(scope);
      const assertBound = async () => {
        await assertSavedBrowserLease(scope, token);
        const current = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
        if (!current || current.generation !== active.generation || current.personEpoch !== active.personEpoch
          || current.memberKey !== scope.principalId
          || !(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch!)).includes(input.targetId)) {
          throw new BrowserGenerationFenced("Signup browser changed.");
        }
      };
      const evaluate = async (mode: "inspect" | "submit" | "check", passwords: readonly string[]) => {
        await assertBound();
        if (mode === "submit") dispatched = true;
        const response = await cookieCdp(cdpUrl, "Runtime.evaluate", {
          expression: signupFormExpression(input, mode, passwords), returnByValue: true, awaitPromise: true
        }, undefined, signal ?? AbortSignal.timeout(10_000), input.targetId);
        const value = (response?.result as { value?: unknown } | undefined)?.value;
        if (response?.exceptionDetails || !SIGNUP_OUTCOMES.includes(value as SignupOutcome)) throw new Error("Signup result unavailable.");
        await assertBound();
        return value as SignupOutcome;
      };
      const update = async () => {
        await assertBound();
        if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
          state?.phase ?? "available", JSON.stringify(expected), revision, token)) throw new BrowserGenerationFenced("Signup state changed.");
        revision = revision === 0 ? 2 : revision + 1;
      };
      const finish = async (outcome: SignupOutcome) => {
        if (outcome === "validation_failed" || outcome === "not_enabled") {
          expected.signup = attempts.filter(attempt => attempt.origin !== input.website);
          if (!expected.signup.length) delete expected.signup;
          await update();
        }
        return result(outcome);
      };
      if (input.mode === "check") {
        const passwords = await memory.privateInputSecrets(scope.orgId, scope.sessionId, scope.principalId,
          { label, origin: input.website });
        return finish(await evaluate("check", passwords));
      }
      const before = await evaluate("inspect", []);
      if (before !== "ready") return result(before);
      const groups = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!@#%"];
      const alphabet = groups.join("");
      const chars = groups.map(group => group[randomInt(group.length)]!);
      while (chars.length < input.passwordLength) chars.push(alphabet[randomInt(alphabet.length)]!);
      for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j]!, chars[i]!]; }
      const password = chars.join("");
      await memory.retainPrivateInputSecret(scope.orgId, scope.sessionId, scope.principalId,
        { label, origin: input.website, browserGeneration: active.generation }, password);
      attempts.push({ generation: active.generation, targetId: input.targetId, origin: input.website, formHash, callId: scope.callId });
      expected.signup = attempts;
      await update();
      const submitted = await evaluate("submit", [password]);
      if (submitted !== "submitted") return finish(submitted);
      await delay(savedLoginTiming.signupSettleMs, undefined, { signal });
      return finish(await evaluate("check", [password]));
    }, false, 30));
  } catch {
    // CDP exceptions may contain website-controlled text, including secrets.
    return result("unavailable", dispatched);
  }
}

export type PrivateBrowserInput = { website: string; targetId: string } & (
  | { mode: "ask"; label?: string; kind?: "text" | "secret" }
  | { mode: "fields" }
  | { mode: "fill"; requestId?: string; selector?: string; submitSelector?: string });

/**
 * The private card for a value the model must not see that is not a website login, such as a PIN. ask raises
 * the card for the chat's own tab on one website. fill types the sealed value through the runtime's own CDP
 * connection, never through the chat's VM, and returns only whether it typed. fields lists the page's text
 * fields with every private value masked.
 */
export async function privateBrowserInput(scope: SavedBrowserScope, input: PrivateBrowserInput, signal?: AbortSignal) {
  let dispatched = false;
  const unavailable = (message: string) => ({ ok: false, code: "private_input_unavailable", browserOutcomeUnknown: dispatched, message });
  try {
    return await withBrowserCdpSession(() => withSavedBrowserLease(scope, async token => {
      let website: URL;
      try { website = new URL(input.website); } catch { return unavailable("Use the exact HTTPS origin of the page you inspected."); }
      if (website.protocol !== "https:" || website.origin !== input.website || website.username || website.password) {
        return unavailable("Use the exact HTTPS origin of the page you inspected.");
      }
      const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
      if (!active || active.memberKey !== scope.principalId || active.personEpoch === null) return unavailable("The browser is not open. Open the page first.");
      const cdpUrl = await endpoint(scope);
      const assertBound = async () => {
        await assertSavedBrowserLease(scope, token);
        const current = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
        if (!current || current.generation !== active.generation || current.personEpoch !== active.personEpoch
          || current.memberKey !== scope.principalId
          || !(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch!)).includes(input.targetId)) {
          throw new BrowserGenerationFenced("Private input browser changed.");
        }
      };
      const evaluate = async (expression: string): Promise<unknown> => {
        await assertBound();
        const response = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true },
          undefined, signal ?? AbortSignal.timeout(10_000), input.targetId);
        if (!response || response.exceptionDetails) throw new Error("Private input page read failed.");
        await assertBound();
        return (response.result as { value?: unknown } | undefined)?.value;
      };
      const report = (step: "asked" | "filled" | "fill_refused", extra: { kind?: "text" | "secret"; reason?: "not_entered" | "wrong_website" | "field_unusable" } = {}) =>
        reportPrivateInput({ orgId: scope.orgId, sessionId: scope.sessionId, memberId: scope.principalId, step, origin: input.website, ...extra });
      if (await evaluate("location.origin") !== input.website) {
        if (input.mode === "fill") report("fill_refused", { reason: "wrong_website" });
        return unavailable("That tab is not on this website. Inspect current_tab() again and use its targetId and origin.");
      }
      if (input.mode === "ask") {
        const label = input.label?.trim() ?? "";
        if (!PRIVATE_INPUT_LABEL.test(label)) return unavailable("Give a short plain label of 1 to 80 letters, digits, spaces or . , ' ( ) : / + & ? ! @ # % - and nothing else.");
        const requested = await memory.requestPrivateInput(scope.orgId, scope.sessionId, scope.principalId,
          { label, kind: input.kind ?? "secret", origin: input.website, browserGeneration: active.generation });
        report("asked", { kind: requested.kind });
        return { ok: true, code: "private_input_requested", browserOutcomeUnknown: false, requestId: requested.id, status: "waiting_for_person",
          modelInstruction: `A private card asking for "${requested.label}" is open in chat now. End your turn: tell the person to type it into that card, never in chat. The chat continues by itself when they send it. You will not see the value. Then call private_input fields and fill with this requestId.` };
      }
      if (input.mode === "fields") {
        const forms = secretForms(await memory.privateInputSecrets(scope.orgId, scope.sessionId, scope.principalId));
        const mask = forms.length === 0 ? (text: string) => text : secretMatcher(forms).scrub;
        // The origin is checked again in the same evaluation, so a redirect after the first check reads nothing.
        const listed = listedFields(await evaluate(listFieldsExpression(input.website)), mask);
        if (listed === null) return unavailable("The page changed or its fields could not be read. Inspect current_tab() again.");
        return { ok: true, code: "private_input_fields", browserOutcomeUnknown: false, ...listed };
      }
      if (!input.requestId || !/^pi_[0-9a-f]{10}$/u.test(input.requestId) || !input.selector) {
        return unavailable("fill needs the requestId that ask returned and a selector from fields.");
      }
      const value = await memory.privateInputValue(scope.orgId, scope.sessionId, scope.principalId, input.requestId, input.website);
      if (value === null) {
        report("fill_refused", { reason: "not_entered" });
        return unavailable("That private input is not entered yet, was raised for another website, or has expired. Nothing was typed. Ask again with private_input ask on this website.");
      }
      dispatched = true;
      const filled = await evaluate(fillPrivateExpression(input.selector, value, input.website)) === true;
      report(filled ? "filled" : "fill_refused", filled ? {} : { reason: "field_unusable" });
      if (!filled) return { ok: false, code: "private_input_field_unusable", browserOutcomeUnknown: false,
        message: "Nothing was typed: the selector did not match one plain visible text field, or one single-character box per character. Call private_input fields and pick another selector." };
      if (!input.submitSelector) return { ok: true, code: "private_input_filled", browserOutcomeUnknown: false,
        modelInstruction: "The value was typed. Check the page with a script. If it needs its own button pressed, call fill again with submitSelector. Do not read, print or screenshot that field." };
      const submitted = await evaluate(privateSubmitExpression(input.submitSelector, input.website));
      return submitted === "submitted"
        ? { ok: true, code: "private_input_submitted", browserOutcomeUnknown: false,
          modelInstruction: "The value was typed and the website's button was pressed. Check the page with a script before continuing. Do not read, print or screenshot that field." }
        : { ok: false, code: submitted === "not_enabled" ? "private_input_submit_not_enabled" : "private_input_submit_unavailable", browserOutcomeUnknown: false,
          message: "The value was typed, but the button was not pressed: it did not match one visible, enabled button on this website. Call fill again with the requestId and the right submitSelector." };
    }, false, 30));
  } catch {
    // CDP exceptions may contain website-controlled text, including the value.
    return unavailable("The private card could not reach the page. Make a fresh observation before trying again.");
  }
}

/** The submit call may run this long. The page may wait for its button for most of it. */
const SUBMIT_CALL_LIMIT_MS = 10_000;
const SUBMIT_WAIT_MS = SUBMIT_CALL_LIMIT_MS * 8 / 10;

/** The page reported that it pressed nothing, so the person can try again and no second press is possible. */
const NOT_SENT: Record<Exclude<LoginSubmitOutcome, "clicked">, { code: BrowserLoginFailureCode; message: string }> = {
  page_changed: { code: "form_changed", message: "The sign-in form changed before it was sent." },
  fields_missing: { code: "fields_changed", message: "Sign-in fields changed." },
  not_enabled: { code: "button_not_enabled", message: "The website did not enable its sign-in button." }
};
class SubmitNotSent extends Error {
  readonly code: BrowserLoginFailureCode;
  constructor(outcome: Exclude<LoginSubmitOutcome, "clicked">) {
    super(NOT_SENT[outcome].message);
    this.code = NOT_SENT[outcome].code;
  }
}

export interface PrivateBrowserLoginForm {
  step: LoginForm["step"] | "waiting";
  accountType?: LoginForm["accountType"];
  website: string | null;
  token?: string;
  invalid?: boolean;
  /** Informational only. The saved-submit boundary checks the sealed form again. */
  savedLoginEligible?: true;
  /** The page's own fields, labels and options, for the card to show as they are. */
  fields?: LoginField[];
  submitLabel?: string;
  /** The website checks no value formats itself, so the card checks none either. */
  noValidate?: true;
  /** The page's captcha image, for a `fields` form that has one. */
  captchaImage?: string;
}
interface LoginFormBinding {
  purpose: "private-browser-login-form-v1";
  orgId: string;
  sessionId: string;
  principalId: string;
  revision: number;
  generation: number;
  target: string;
  expires: number;
  form: LoginForm;
}
const formFingerprint = (form: LoginForm) => createHash("sha256").update(form.shape).digest("hex");

const FIELD_ROLES = new Set(["email", "password", "code", "account", "identifier", "captcha"]);
const boundedText = (value: unknown, max: number, min = 0) => typeof value === "string" && value.length >= min && value.length <= max;
/** The page's own field list is bounded before anyone sees it. Options travel only to the card, never in the sealed form. */
function pageFields(value: unknown): value is LoginField[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 12 && JSON.stringify(value).length <= 64_000
    && value.every(item => {
      const field = item as Partial<LoginField> | null;
      return typeof field === "object" && field !== null && boundedText(field.label, 200, 1) && typeof field.type === "string"
        && /^[a-z-]{1,20}$/u.test(field.type) && typeof field.required === "boolean"
        && (field.placeholder === undefined || boundedText(field.placeholder, 200)) && (field.autocomplete === undefined || boundedText(field.autocomplete, 60))
        && (field.maxLength === undefined || (Number.isInteger(field.maxLength) && field.maxLength > 0))
        && (field.minLength === undefined || (Number.isInteger(field.minLength) && field.minLength > 0))
        && (field.pattern === undefined || boundedText(field.pattern, 1_000, 1))
        && [field.min, field.max, field.step].every(rule => rule === undefined || boundedText(rule, 40, 1))
        && (field.selected === undefined || boundedText(field.selected, 200)) && (field.filled === undefined || field.filled === true)
        && (field.emptyAllowed === undefined || (field.emptyAllowed === true && field.type === "select"))
        && (field.role === undefined || FIELD_ROLES.has(field.role))
        && (field.options === undefined || (field.type === "select" && Array.isArray(field.options) && field.options.length >= 1
          && field.options.length <= 250 && field.options.every(option => boundedText(option?.value, 200) && boundedText(option?.label, 80, 1))));
    });
}

/** The browser's own rule for an email box, from the HTML standard, so nothing an email box accepts is refused here. */
const BROWSER_EMAIL = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/u;

/**
 * A typed value for one page field, held to the rules the page itself sets. A select's value is checked against the
 * live page. A form whose browser checks are off is held to no format, as the website itself would send it.
 */
function pageFieldValue(field: LoginField, value: unknown, checks: boolean): boolean {
  // Only a box the page already filled may be kept as it is. A captcha changes with every page, so it is always answered.
  if (value === null) return field.filled === true && field.role !== "captcha" && !["checkbox", "select"].includes(field.type);
  if (field.type === "checkbox") return typeof value === "boolean" && (!field.required || value);
  if (typeof value !== "string" || value.length > Math.min(field.maxLength ?? 4_096, 4_096)) return false;
  if (field.required && !value.trim() && !field.emptyAllowed) return false;
  // The page's pattern is checked by the card and by the page itself, never run here.
  if (value && field.minLength !== undefined && value.length < field.minLength) return false;
  return !checks || field.type !== "email" || !value.trim() || BROWSER_EMAIL.test(value.trim());
}

/**
 * The page's captcha image, for the card only. It is read from the image the page
 * already loaded, never from a screenshot: the card asks for the form every few
 * seconds, and a clipped capture of the live tab would flash in the chat's Browser
 * view each time.
 */
async function captchaImage(cdpUrl: string, target: string, form: LoginForm): Promise<string | undefined> {
  const read = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: captchaImageExpressionFor(form.selection, form.root), returnByValue: true },
    undefined, AbortSignal.timeout(10_000), target);
  const found = (read?.result as { value?: { shape?: unknown; data?: unknown } | null } | undefined)?.value;
  if (!found || found.shape !== form.shape || typeof found.data !== "string") return undefined;
  const data = found.data.slice("data:image/png;base64,".length);
  return found.data.startsWith("data:image/png;base64,") && data.length > 0 && data.length <= 280_000 && /^[A-Za-z0-9+/]+=*$/u.test(data)
    ? found.data : undefined;
}

/** Recreate an unavailable owner-bound form. Provider errors propagate without replacing a live browser. */
async function recoverPrivateBrowserLoginForm(scope: SavedBrowserScope): Promise<{ generation: number; cdpUrl: string } | null> {
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state?.challenge || !["available", "ready", "not_saved", "private"].includes(state.phase)
    || state.operationPending || state.startupToken || state.cancellationPending || state.stoppingGeneration !== null
    || scope.automationReadOnly) return null;
  const expected = JSON.parse(state.challenge) as Challenge;
  // An uncertain credential action stays fenced even when its browser is gone.
  if (state.phase !== "ready" && expected.submittedFormFingerprint && expected.confirmedSubmissionRevision !== state.revision) return null;
  const destination = state.phase === "private" ? expected : expected.recovery ?? (state.phase === "ready" ? expected : null);
  if (!destination) return null;
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (active && active.memberKey !== scope.principalId) throw new Error("Private browser ownership could not be verified.");
  if (active && active.generation !== state.browserGeneration) throw new Error("Sign-in browser changed.");
  const endpoints = active ? await cloudBrowser.cloudBrowserEndpoints(active) : null;
  if (active && endpoints?.cdpUrl && !(state.phase === "ready" && !state.selectedTarget)) {
    return { generation: active.generation, cdpUrl: endpoints.cdpUrl };
  }
  if (state.phase === "private") {
    await openSavedBrowserForOwner(scope);
  } else {
    await withSavedBrowserLease(scope, async token => {
      // Admission and revision are checked again under the operation lease.
      const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      if (current?.revision !== state.revision) throw new Error("Sign-in card changed.");
      const opened = await cloudBrowser.ensureCloudBrowser(scope.orgId, scope.sessionId, scope.principalId, null, token);
      await assertSavedBrowserLease(scope, token);
      const admitted = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      if (state.phase === "ready") {
        const restarted: Challenge = { ...expected, recovery: { origin: destination.origin, ...(destination.oidc ? { oidc: destination.oidc } : {}) } };
        delete restarted.submittedFormFingerprint; delete restarted.confirmedSubmissionRevision;
        if (!admitted || !await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
          "available", JSON.stringify(restarted), admitted.revision, token)) throw new Error("Sign-in card changed.");
      }
      const next = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      const created = opened.endpoints.cdpUrl ? await cookieCdp(opened.endpoints.cdpUrl, "Target.createTarget",
        { url: destination.oidc?.applicationOrigin ?? destination.origin, background: false }) : null;
      if (!next || typeof created?.targetId !== "string" || !await memory.selectBrowserLoginTarget(scope.orgId, scope.sessionId,
        scope.principalId, next.revision, opened.browser.generation, created.targetId, token)) throw new Error("Sign-in card changed.");
      if (opened.browser.personEpoch !== null) await memory.recordCloudBrowserTab(scope.orgId, scope.sessionId, opened.browser.personEpoch, created.targetId);
    }, false, cloudBrowser.cloudBrowserStartLeaseSeconds());
    if (state.phase === "ready" && expected.account && destination.origin === expected.origin && isDeepStrictEqual(destination.oidc, expected.oidc)) {
      const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      if (current?.phase === "available" && !current.cancellationPending && current.selectedTarget && current.browserGeneration !== null) {
        await startPrivateBrowserLogin(scope, expected.origin, expected.account, current.revision,
          { target: current.selectedTarget, generation: current.browserGeneration, ...(expected.oidc ? { oidc: expected.oidc } : {}) });
        // A previously completed sign-in can restore its profile without any
        // credential entry. Hand the new page to the model for account inspection.
        const prepared = await preparePrivateBrowserLoginForm(scope);
        if (prepared.form.step === "browser") await checkPrivateBrowserLogin(scope, undefined, true,
          { modelManaged: scope.callId !== undefined });
      }
    }
  }
  return null;
}

/** Recover before dispatch, using the same owner/account path for chats and
 * leased automations. This never executes the script that found the loss. */
export async function recoverBrowserSession(scope: SavedBrowserScope): Promise<SavedBrowserLoginView | null> {
  await owner(scope);
  const before = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (before?.phase !== "ready" || !before.challenge || scope.automationReadOnly) return null;
  await recoverPrivateBrowserLoginForm(scope);
  const after = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  return after && (after.revision !== before.revision || after.browserGeneration !== before.browserGeneration)
    ? savedBrowserLoginView(scope) : null;
}

const signInEntryFingerprint = (origin: string) => createHash("sha256").update(`sign-in-entry:${origin}`).digest("hex");

async function openRecoveredSignInEntry(scope: SavedBrowserScope, state: memory.BrowserLoginSession, origin: string): Promise<boolean> {
  if (scope.automationReadOnly || state.browserGeneration === null || !state.selectedTarget) return false;
  const expected = state.challenge ? JSON.parse(state.challenge) as Challenge : null;
  if (expected?.submittedFormFingerprint && expected.confirmedSubmissionRevision !== state.revision) return false;
  const fingerprint = signInEntryFingerprint(origin);
  if (expected?.submittedFormFingerprint === fingerprint) return false;
  const click = async () => {
    await owner(scope);
    const result = await cookieCdp(await endpoint(scope), "Runtime.evaluate", { expression: signInLinkExpression(origin), returnByValue: true },
      undefined, AbortSignal.timeout(10_000), state.selectedTarget!);
    const value = (result?.result as { value?: unknown } | undefined)?.value;
    if (typeof value !== "boolean") throw new Error("Website form unavailable.");
    return value;
  };
  if (state.phase !== "private") return withSavedBrowserLease(scope, async token => {
    if ((await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId))?.revision !== state.revision) throw new Error("Sign-in card changed.");
    await assertSavedBrowserLease(scope, token);
    return click();
  });
  const token = await memory.claimPrivateBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId,
    state.revision, state.browserGeneration, state.selectedTarget, fingerprint);
  if (!token) throw new Error("Sign-in state changed.");
  try {
    if (!await memory.privateBrowserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId,
      token, state.revision + 1, state.browserGeneration, state.selectedTarget)) throw new Error("Private sign-in was stopped.");
    const opened = await click();
    if (opened) await confirmPrivateLoginSubmission(scope, token, state, fingerprint);
    else {
      // Remember the checked entry even when the page has no sign-in link.
      // Otherwise each passive prepare claims another operation and changes
      // the revision while the person is trying to finish private entry.
      // No acknowledged click is recorded, so this cannot bind an OIDC form.
      const checked: Challenge = { ...expected!, submittedFormFingerprint: fingerprint };
      delete checked.confirmedSubmissionRevision; delete checked.confirmedSubmissionFingerprint;
      await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
        "private", JSON.stringify(checked), state.revision + 1, token);
    }
    return opened;
  } finally { await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token); }
}

/** Describe only the current, owner-bound website form. No page text or input values leave the runtime. */
export async function preparePrivateBrowserLoginForm(scope: SavedBrowserScope): Promise<{ login: SavedBrowserLoginView; form: PrivateBrowserLoginForm }> {
  const trace = browserLoginTrace();
  trace?.stage("owner");
  await owner(scope);
  trace?.stage("state");
  const recoveredEndpoint = await recoverPrivateBrowserLoginForm(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  let login = await savedBrowserLoginView(scope);
  trace?.note({ phaseBefore: state?.phase, revisionBefore: state?.revision, browserGeneration: state?.browserGeneration ?? undefined,
    website: login.website ?? undefined });
  if (["verifying", "checking"].includes(state?.phase ?? "") || state?.operationPending || state?.startupToken || state?.cancellationPending || state?.stoppingGeneration != null) {
    trace?.note({ waitingReason: state?.phase === "checking" ? "checking" : state?.operationPending ? "operation_pending"
      : state?.startupToken ? "startup_token" : state?.cancellationPending ? "cancellation_pending" : "stopping" });
    return { login, form: { step: "waiting", website: login.website } };
  }
  trace?.stage("browser");
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  trace?.note({ browserActive: active !== null && active !== undefined });
  if (!active || active.memberKey !== scope.principalId || active.generation !== state?.browserGeneration || !state.selectedTarget) {
    throw new Error("Open the website sign-in page first.");
  }
  const cdpUrl = recoveredEndpoint?.generation === active.generation ? recoveredEndpoint.cdpUrl : await endpoint(scope);
  const evaluate = () => cookieCdp(cdpUrl, "Runtime.evaluate", { expression: selectedFormExpression(state), returnByValue: true },
    undefined, AbortSignal.timeout(10_000), state.selectedTarget!);
  const result = await (trace ? trace.time("cdp_form_read", evaluate) : evaluate());
  let form = (result?.result as { value?: LoginForm } | undefined)?.value;
  if (!form || !["email", "email_password", "password", "code", "fields", "browser"].includes(form.step)
    || (form.accountType !== undefined && !["email", "text"].includes(form.accountType))
    || typeof form.shape !== "string" || form.shape.length > 8_192
    || !URL.canParse(form.origin) || new URL(form.origin).protocol !== "https:") throw new Error("Website form unavailable.");
  // The card shows the page's own fields exactly, or keeps its own wording. A list it cannot trust is never shown.
  if (form.fields !== undefined && !pageFields(form.fields)) {
    delete form.fields;
    if (form.step === "fields") form = { ...form, step: "browser", shape: "" };
  }
  if (form.submitLabel !== undefined && !boundedText(form.submitLabel, 80, 1)) delete form.submitLabel;
  if (form.noValidate !== undefined && form.noValidate !== true) delete form.noValidate;
  if (!savedLoginFields(form)) delete form.savedLogin;
  // Options go to the card only, so the sealed token stays small. The page checks a chosen option again when it is typed.
  const shownFields = form.fields;
  if (form.fields) form.fields = form.fields.map(({ options: _options, ...field }) => field);
  let expected: Challenge | null = state.challenge ? JSON.parse(state.challenge) : null;
  // Remember rejection before clearing fields, since that can hide the site's error.
  if (state.phase === "private" && expected?.origin === form.origin && form.invalid
    && expected.rejectedFormFingerprint !== formFingerprint(form)) {
    const recovered = await recoverRejectedPrivateForm(scope, state, cdpUrl, form);
    if (!recovered) return { login: await savedBrowserLoginView(scope), form: { step: "waiting", website: login.website } };
    Object.assign(state, recovered);
    expected = JSON.parse(recovered.challenge);
    login = await savedBrowserLoginView(scope);
  }
  // Booleans about the page leave only as telemetry. Sealing the form must not carry them.
  const observed = form.observed;
  delete form.observed;
  trace?.note({ pageHost: form.origin, pagePath: observed?.path, candidateCount: observed?.candidateCount,
    submitDisabled: observed?.submitDisabled, inputFilled: observed?.inputFilled, inputFocused: observed?.inputFocused,
    alertVisible: observed?.alertVisible });
  // An account named on a landing page has not sent any credentials. Follow
  // that page's plain sign-in entry before falling back to manual browsing.
  if (state.phase === "private" && expected?.origin === form.origin && !expected.oidc
    && !expected.submittedFormFingerprint && form.step === "browser") {
    const opened = await openRecoveredSignInEntry(scope, state, form.origin);
    return { login: await savedBrowserLoginView(scope), form: { step: opened ? "waiting" : "browser", website: form.origin } };
  }
  // Only the acknowledged entry click can bind its resulting OIDC form. The
  // observed return must name the exact application, and no password has been
  // submitted. Future credential tokens belong to this provider's own origin.
  if (state.phase === "private" && expected && !expected.oidc && expected.origin !== form.origin
    && ["email", "email_password", "password"].includes(form.step) && form.oidc?.applicationOrigin === expected.origin
    && expected.submittedFormFingerprint === signInEntryFingerprint(expected.origin)
    && expected.confirmedSubmissionRevision === state.revision
    && expected.confirmedSubmissionFingerprint === expected.submittedFormFingerprint) {
    const next: Challenge = { ...expected, origin: form.origin, oidc: form.oidc };
    delete next.submittedFormFingerprint; delete next.confirmedSubmissionRevision; delete next.confirmedSubmissionFingerprint;
    if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "private",
      JSON.stringify(next), state.revision)) throw new Error("Sign-in card changed.");
    state.revision++; state.challenge = JSON.stringify(next); expected = next;
    login = await savedBrowserLoginView(scope);
  }
  const applicationOrigin = state.phase === "private" ? expected?.oidc?.applicationOrigin
    : expected?.recovery?.oidc?.applicationOrigin ?? (state.phase === "ready" ? expected?.oidc?.applicationOrigin : undefined);
  if (state.phase === "ready" && form.step === "browser" && applicationOrigin === form.origin) {
    return { login, form: { step: "waiting", website: expected!.origin } };
  }
  if (form.step === "browser" && applicationOrigin === form.origin) {
    // Restart authorization through the application, never a stale provider
    // request URL. This clicks no credential, consent, or account-change action.
    const opened = await openRecoveredSignInEntry(scope, state, applicationOrigin);
    if (opened || state.phase === "private") return { login: await savedBrowserLoginView(scope),
      form: { step: opened ? "waiting" : "browser", website: expected?.origin ?? null } };
    // The restored application may already be signed in. Naming the account
    // still uses the original provider binding, including its verified return.
    form = { ...form, origin: expected!.recovery!.origin, oidc: expected!.recovery!.oidc };
  }
  if (["available", "ready", "not_saved"].includes(state.phase)) {
    const recovery = applicationOrigin === form.origin ? expected!.recovery! : { origin: form.origin, ...(form.oidc ? { oidc: form.oidc } : {}) };
    const remembered: Challenge = { ...(expected ?? { origin: form.origin, account: "" }), recovery };
    if (!isDeepStrictEqual(expected?.recovery, recovery) && !await memory.rememberBrowserLoginRecovery(scope.orgId, scope.sessionId,
      scope.principalId, state.revision, active.generation, state.selectedTarget, JSON.stringify(remembered))) throw new Error("Sign-in card changed.");
  }
  // A completed removal can request a fresh login before its website opens.
  // Do not replace that owner-bound destination with the unrelated current tab.
  if (state.phase === "account_required" && expected?.account === "" && expected.origin !== form.origin) {
    if (form.step !== "browser") throw new Error("Open the website sign-in page first.");
    // The person may have signed in directly in the selected browser. Recover
    // only the return origin from that tab's actual authorization history.
    // The card still asks which account to verify; no credentials are read.
    const cdpUrl = await endpoint(scope);
    await bindPrivateOidcReturn((method, params, target) => cookieCdp(cdpUrl, method, params,
      undefined, AbortSignal.timeout(10_000), target), state.selectedTarget, expected, form.origin);
    if (form.step !== "browser" || !expected.oidc || !accountOriginMatches(expected, form.origin)) {
      throw new Error("Open the website sign-in page first.");
    }
    form = { ...form, origin: expected.origin, oidc: expected.oidc };
  }
  // A code is a follow-up to this private sign-in, never an unrelated payment or permission confirmation.
  if (form.step === "code" && (state.phase !== "private" || !expected?.submittedFormFingerprint)) form = { ...form, step: "browser", shape: "" };
  if (state.phase === "private" && expected?.origin !== form.origin) return { login, form: { step: "browser", website: expected?.origin ?? null } };
  if (state.phase === "account_required" && expected && !accountOriginMatches(expected, form.origin)) {
    return { login, form: { step: "browser", website: expected.origin } };
  }
  if (expected?.origin === form.origin && expected.rejectedFormFingerprint === formFingerprint(form)) form = { ...form, invalid: true };
  if (state.phase === "private" && expected?.confirmedSubmissionRevision === state.revision
    && expected.submittedFormFingerprint === formFingerprint(form) && !form.invalid) {
    trace?.note({ waitingReason: "submitted_form_unchanged" });
    return { login, form: { step: "waiting", website: form.origin } };
  }
  // A captcha the card cannot show is answered in the Browser.
  // A single failed cut is tried again, so a brief hiccup does not send the person to the Browser.
  const cutCaptcha = () => captchaImage(cdpUrl, state.selectedTarget!, form!).catch(browserSwallowed("sign_in.captcha_image", undefined));
  const captcha = form.step === "fields" && form.fields?.some(field => field.role === "captcha")
    ? await cutCaptcha() ?? await cutCaptcha() : undefined;
  if (form.step === "fields" && form.fields?.some(field => field.role === "captcha") && captcha === undefined) form = { ...form, step: "browser", shape: "" };
  // The token must stay within what the sign-in routes accept. A form too large to seal is finished in the Browser.
  const oversized = form.fields !== undefined && Buffer.byteLength(JSON.stringify(form)) > 15_000;
  if (oversized && form.step === "fields") form = { ...form, step: "browser", shape: "" };
  if (form.step === "browser" || oversized) { delete form.fields; delete form.submitLabel; }
  const binding: LoginFormBinding = { purpose: "private-browser-login-form-v1", orgId: scope.orgId, sessionId: scope.sessionId,
    principalId: scope.principalId, revision: state.revision, generation: active.generation, target: state.selectedTarget,
    expires: Date.now() + 5 * 60_000, form };
  return { login, form: { step: form.step, accountType: form.accountType, website: form.origin, invalid: form.invalid, token: memory.seal(JSON.stringify(binding)),
    ...(savedLoginFields(form) ? { savedLoginEligible: true as const } : {}),
    ...(form.fields && shownFields ? { fields: shownFields } : {}), ...(form.submitLabel ? { submitLabel: form.submitLabel } : {}),
    ...(form.fields && shownFields && form.noValidate ? { noValidate: true as const } : {}), ...(captcha ? { captchaImage: captcha } : {}) } };
}

/** Recheck the browser before a person's submit and renew proof only for the same bound form. */
export async function refreshPrivateBrowserLoginFormToken(scope: SavedBrowserScope, token: string): Promise<string> {
  try {
    return await readFreshPrivateBrowserLoginFormToken(scope, token);
  } catch (cause) {
    if (["form_unavailable", "browser_unavailable", "timeout", "lock_timeout", "statement_timeout", "db_conflict", "operation_running"]
      .includes(classifyBrowserLoginFailure(cause))) {
      throw Object.assign(new Error("The website sign-in form is temporarily unavailable.", { cause }), {
        code: "browser_unavailable", credentialSubmissionNotStarted: true
      });
    }
    throw cause;
  }
}

async function readFreshPrivateBrowserLoginFormToken(scope: SavedBrowserScope, token: string): Promise<string> {
  await owner(scope);
  if (typeof token !== "string" || token.length > 24_000) throw new Error("Invalid private sign-in request.");
  const previous = JSON.parse(memory.open(token)) as LoginFormBinding;
  if (previous.purpose !== "private-browser-login-form-v1" || previous.orgId !== scope.orgId || previous.sessionId !== scope.sessionId
    || previous.principalId !== scope.principalId || !Number.isFinite(previous.expires)) throw new Error("Sign-in card expired.");
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state || state.revision !== previous.revision || state.browserGeneration !== previous.generation
    || state.selectedTarget !== previous.target || state.cancellationPending || state.stoppingGeneration != null
    || state.operationPending || state.startupToken) throw new Error("Sign-in card changed.");
  const prepared = await preparePrivateBrowserLoginForm(scope);
  if (!prepared.form.token) throw new Error("Sign-in card changed.");
  const next = JSON.parse(memory.open(prepared.form.token)) as LoginFormBinding;
  if (next.revision !== previous.revision || next.generation !== previous.generation || next.target !== previous.target
    || !isDeepStrictEqual(next.form, previous.form)) throw new Error("Sign-in card changed.");
  return prepared.form.token;
}

/**
 * Clicks one unambiguous same-origin sign-in entry on the page this sign-in is
 * waiting on, for a site whose landing page shows no form. It acts only on the
 * owner-bound tab, and only while that tab is on the website being signed in to.
 */
export async function openPrivateSignInPage(scope: SavedBrowserScope): Promise<boolean> {
  await owner(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  const expected: Challenge | null = state?.challenge ? JSON.parse(state.challenge) : null;
  if (!state || !expected || !state.selectedTarget || state.browserGeneration === null || state.cancellationPending || state.stoppingGeneration != null
    || !["private", "account_required"].includes(state.phase)) return false;
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (!active || active.memberKey !== scope.principalId || active.generation !== state.browserGeneration) return false;
  const result = await cookieCdp(await endpoint(scope), "Runtime.evaluate", { expression: signInLinkExpression(expected.oidc?.applicationOrigin ?? expected.origin), returnByValue: true },
    undefined, AbortSignal.timeout(10_000), state.selectedTarget);
  return (result?.result as { value?: unknown } | undefined)?.value === true;
}

/** A dedicated authenticated route calls this; it is never a model tool. */
export async function submitPrivateBrowserLoginForm(scope: SavedBrowserScope, token: string, credential: LoginCredential,
  savedFields = false): Promise<{ login: SavedBrowserLoginView; form: PrivateBrowserLoginForm }> {
  const trace = browserLoginTrace();
  trace?.stage("owner");
  await owner(scope);
  trace?.stage("token");
  if (typeof token !== "string" || token.length > 24_000 || !credential || typeof credential !== "object"
    || Object.keys(credential).some(key => !["email", "password", "passcode", "fields"].includes(key))) throw new Error("Invalid private sign-in request.");
  const binding = JSON.parse(memory.open(token)) as LoginFormBinding;
  if (binding.purpose !== "private-browser-login-form-v1" || binding.orgId !== scope.orgId || binding.sessionId !== scope.sessionId
    || binding.principalId !== scope.principalId || binding.expires < Date.now()) throw new Error("Sign-in card expired.");
  trace?.stage("state");
  let state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  trace?.note({ phaseBefore: state?.phase, revisionBefore: state?.revision, formStep: binding.form.step, website: binding.form.origin });
  // A Cancel that landed first stopped this sign-in; the card did not go stale.
  if (state?.phase === "cancelled" || state?.cancellationPending) throw new Error("Private sign-in was stopped.");
  if (!state || state.revision !== binding.revision || state.browserGeneration !== binding.generation || state.selectedTarget !== binding.target
    || state.cancellationPending || state.stoppingGeneration != null) throw new Error("Sign-in card changed.");
  trace?.stage("browser");
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  trace?.note({ browserActive: active !== null && active !== undefined, browserGeneration: active?.generation });
  if (!active || active.generation !== binding.generation || active.memberKey !== scope.principalId) throw new Error("Sign-in browser changed.");
  const expected: Challenge | null = state.challenge ? JSON.parse(state.challenge) : null;
  const initial = state.phase !== "private";
  trace?.note({ initial });
  // A `fields` form is answered field by field, held to the page's own rules. Its account is the field the page names it with.
  const step = binding.form.step;
  const sealedFields = binding.form.fields;
  const typed = credential.fields;
  const saved = savedFields ? savedLoginFields(binding.form) : undefined;
  if (savedFields && !saved) throw new Error("This sign-in step cannot use a saved login.");
  if (step === "fields" ? !sealedFields || !Array.isArray(typed) || typed.length !== sealedFields.length
    || sealedFields.some((field, index) => saved && index !== saved.account && index !== saved.password
      ? typed[index] !== null : !pageFieldValue(field, typed[index], !binding.form.noValidate)) : typed !== undefined) throw new Error("Sign-in fields changed.");
  // A box that names the account only by sitting before the password, such as "Enrollment No/Username", names it on a
  // first step. On a later step it may be a workspace, so it is the person's own answer, never held to the account.
  const accountIndex = step === "fields" ? sealedFields!.findIndex(field => field.role === "account" || (initial && field.role === "identifier")) : -1;
  if (step === "fields" && credential.email !== undefined && (accountIndex >= 0 || !initial)) throw new Error("Sign-in fields changed.");
  // The account is always typed, so the sign-in knows which one it is.
  if (accountIndex >= 0 && typed![accountIndex] === null) throw new Error("Sign-in fields changed.");
  const email = (accountIndex >= 0 ? typed![accountIndex] as string : credential.email)?.trim();
  // An email format is required only where the page asks for an email, or where the card still shows its own Email field.
  const pageAccount = sealedFields?.find(field => field.role === "email" || field.role === "account" || (initial && field.role === "identifier"));
  // A page that turns its browser checks off takes what its own code allows. The card's own Email field is always an email.
  const pageEmail = pageAccount?.type === "email" && !binding.form.noValidate;
  // A page with no form the card can read is signed in through the Browser, and its account may be any name.
  // Without the page's own field, the account is an email only where the page's box is one, so a username site takes a username.
  const accountEmail = (binding.form.accountType ?? "email") === "email";
  const emailFormat = step === "fields" ? pageEmail : step !== "browser" && (sealedFields === undefined ? accountEmail : pageEmail);
  if ((initial || ["email", "email_password"].includes(step) || accountIndex >= 0)
    && (typeof email !== "string" || !email || email.length > 200 || /[\u0000-\u001f\u007f]/u.test(email)
      || (emailFormat && !BROWSER_EMAIL.test(email)))) throw new Error(emailFormat ? "Enter your email." : "Enter your email or username.");
  if ((credential.email !== undefined || accountIndex >= 0) && (!initial && email !== expected?.account)) throw new Error("Sign-in account changed.");
  const needsPassword = ["password", "email_password"].includes(binding.form.step);
  const claimsPassword = needsPassword || savedFields;
  if (claimsPassword && scope.savedLoginRetryTurnId && expected?.savedLoginRetryTurnId === scope.savedLoginRetryTurnId) {
    throw Object.assign(new Error("The saved password was already retried in this turn. Correct it in the private sign-in card."), { code: "saved_login_retry_used" });
  }
  const needsCode = binding.form.step === "code";
  if (needsPassword && (typeof credential.password !== "string" || !credential.password || credential.password.length > 4_096)) throw new Error("Enter your password.");
  if (needsCode && (typeof credential.passcode !== "string" || !credential.passcode || credential.passcode.length > 128)) throw new Error("Enter the verification code.");
  if ((!needsPassword && credential.password !== undefined) || (!needsCode && credential.passcode !== undefined)) throw new Error("Sign-in fields changed.");
  const values: LoginCredential = { ...(email && step !== "fields" ? { email } : {}), ...(needsPassword ? { password: credential.password } : {}),
    ...(needsCode ? { passcode: credential.passcode } : {}), ...(step === "fields" ? { fields: [...typed!] } : {}) };
  const typesPassword = needsPassword || (step === "fields" && sealedFields!.some(field => field.type === "password"));
  if (initial) {
    const start = () => startPrivateBrowserLogin(scope, binding.form.origin, email!, state!.revision, { target: binding.target, generation: binding.generation, oidc: binding.form.oidc, selection: binding.form.selection });
    await (trace ? trace.time("start_login", start) : start());
    state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  } else if (expected?.origin !== binding.form.origin) throw new Error("Sign-in website changed.");
  if (!state || state.phase !== "private") throw new Error("Private sign-in was stopped.");
  if (binding.form.step === "browser") return { login: await savedBrowserLoginView(scope), form: { step: "browser", website: binding.form.origin } };
  // An answer can stay in an ordinary box after it is sent, so each one is masked in every later browser output before
  // it is typed. The account is not: it is how the person and Puffle confirm who signed in. A dropdown sends the page's own option.
  if (step === "fields") for (const [index, answer] of typed!.entries()) {
    if (typeof answer === "string" && answer.trim() && index !== accountIndex && sealedFields![index]!.type !== "select") {
      await memory.retainPrivateInputSecret(scope.orgId, scope.sessionId, scope.principalId,
        { label: "Sign-in answer", origin: binding.form.origin, browserGeneration: binding.generation }, answer);
    }
  }
  trace?.stage("claim_lease");
  const lease = await memory.claimPrivateBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId,
    state.revision, binding.generation, binding.target, formFingerprint(binding.form), claimsPassword ? scope.savedLoginRetryTurnId : undefined);
  if (!lease) throw new Error("Sign-in submission is already in progress.");
  if (claimsPassword && scope.savedLoginRetryTurnId) state.challenge = JSON.stringify({ ...JSON.parse(state.challenge!), savedLoginRetryTurnId: scope.savedLoginRetryTurnId });
  try {
    await owner(scope);
    const browser = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
    if (browser?.generation !== binding.generation || !await memory.privateBrowserLoginOperationCurrent(scope.orgId, scope.sessionId,
      scope.principalId, lease, state.revision + 1, binding.generation, binding.target)) throw new Error("Sign-in submission was stopped.");
    const submitForm = async () => cookieCdp(await endpoint(scope), "Runtime.evaluate", {
      expression: submitLoginFormExpression(binding.form, values, SUBMIT_WAIT_MS, savedFields), returnByValue: true, awaitPromise: true
    }, undefined, AbortSignal.timeout(SUBMIT_CALL_LIMIT_MS), binding.target);
    const result = await (trace ? trace.time("cdp_submit", submitForm) : submitForm());
    const reported = (result?.result as { value?: unknown } | undefined)?.value;
    const outcome = LOGIN_SUBMIT_OUTCOMES.find(known => known === reported);
    trace?.note({ submitClicked: outcome === "clicked", submitResult: outcome ?? "unknown" });
    // An absent or unreadable response has an unknown outcome. Keep the note and do not retry the credential action automatically.
    if (outcome === undefined) throw new Error("Website sign-in was not confirmed.");
    if (outcome !== "clicked") {
      // The page said it pressed nothing. Restore the card as it was before the claim, so it shows the form again.
      await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "private", state.challenge,
        state.revision + 1, lease);
      throw new SubmitNotSent(outcome);
    }
    trace?.stage("confirm");
    await confirmPrivateLoginSubmission(scope, lease, state, formFingerprint(binding.form), scope.callId !== undefined, binding.form);
  } catch (error) {
    /* A submit that did not go through leaves the password in the field. Empty it
       now, so a script the chat runs next can never read it back. */
    if (typesPassword) await clearPasswordFields(await endpoint(scope), binding.target).catch(browserSwallowed("password_guard.clear", undefined));
    throw error;
  } finally {
    values.fields?.fill("");
    delete values.email; delete values.password; delete values.passcode; delete values.fields;
    await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, lease);
  }
  return { login: await savedBrowserLoginView(scope), form: { step: "waiting", website: binding.form.origin } };
}

/**
 * The host and kind of the website form a sign-in card token was issued for,
 * read from the sealed token and never from the request, so a login can be
 * saved only for the site the person is actually signing in to.
 */
export async function privateLoginFormInfo(scope: SavedBrowserScope, token: string): Promise<{ host: string; step: PrivateBrowserLoginForm["step"] }> {
  await owner(scope);
  if (typeof token !== "string" || token.length > 24_000) throw new Error("Invalid private sign-in request.");
  const binding = JSON.parse(memory.open(token)) as LoginFormBinding;
  if (binding.purpose !== "private-browser-login-form-v1" || binding.orgId !== scope.orgId || binding.sessionId !== scope.sessionId
    || binding.principalId !== scope.principalId || binding.expires < Date.now()) throw new Error("Sign-in card expired.");
  return { host: new URL(binding.form.origin).hostname, step: binding.form.step };
}

/**
 * Fills a website's saved login into that website's own sign-in form. The
 * dedicated authenticated route calls this, never a model tool. `resolve`
 * opens the login saved for the form's host, and is told the step so that only
 * the step that names the account may look at a sibling host. A password is
 * never typed into a host it was not saved for, and the values are never returned.
 */
export async function submitSavedBrowserLoginForm(
  scope: SavedBrowserScope,
  token: string,
  resolve: (host: string, step: PrivateBrowserLoginForm["step"]) => Promise<{ email: string | null; password: string } | null>
): Promise<{ login: SavedBrowserLoginView; form: PrivateBrowserLoginForm }> {
  await owner(scope);
  token = await refreshPrivateBrowserLoginFormToken(scope, token);
  if (typeof token !== "string" || token.length > 24_000) throw new Error("Invalid private sign-in request.");
  const binding = JSON.parse(memory.open(token)) as LoginFormBinding;
  if (binding.purpose !== "private-browser-login-form-v1" || binding.orgId !== scope.orgId || binding.sessionId !== scope.sessionId
    || binding.principalId !== scope.principalId || binding.expires < Date.now()) throw new Error("Sign-in card expired.");
  const step = binding.form.step;
  const savedFields = savedLoginFields(binding.form);
  // The "browser" step only asks which account is signed in, so the saved email answers it.
  if (step !== "email" && step !== "password" && step !== "email_password" && step !== "browser" && !savedFields) throw new Error("This sign-in step cannot use a saved login.");
  const saved = await resolve(new URL(binding.form.origin).hostname, step);
  if (saved === null) throw new Error("No saved login for this website.");
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  const credential: LoginCredential = {};
  if (savedFields) {
    if (saved.email === null) throw new Error("The saved login has no email.");
    credential.fields = binding.form.fields!.map((_, index) => index === savedFields.account ? saved.email : index === savedFields.password ? saved.password : null);
  } else if (state?.phase !== "private" || step !== "password") {
    if (saved.email === null) throw new Error("The saved login has no email.");
    credential.email = saved.email;
  } else if (saved.email !== null) {
    // The email step already named an account. A password from a login for any
    // other account would be rejected by the website and count against it.
    const named: Challenge | null = state.challenge ? JSON.parse(state.challenge) : null;
    if (named === null || named.account.toLowerCase() !== saved.email.toLowerCase()) throw new Error("The saved login is for a different account.");
  }
  if (!savedFields && step !== "email" && step !== "browser") credential.password = saved.password;
  try {
    return await submitPrivateBrowserLoginForm(scope, token, credential, savedFields !== undefined);
  } finally {
    delete credential.email; delete credential.password; credential.fields?.fill(null);
  }
}

async function confirmPrivateLoginSubmission(scope: SavedBrowserScope, lease: string,
  state: memory.BrowserLoginSession, fingerprint: string, modelManaged = false, form?: LoginForm) {
  await owner(scope);
  if (!state.selectedTarget || state.browserGeneration === null || !await memory.privateBrowserLoginOperationCurrent(
    scope.orgId, scope.sessionId, scope.principalId, lease, state.revision + 1, state.browserGeneration, state.selectedTarget)) {
    throw new Error("Private sign-in was stopped.");
  }
  const expected: Challenge = JSON.parse(state.challenge!);
  if (form) bindSelectedForm(expected, state, form);
  delete expected.rejectedFormFingerprint;
  delete expected.confirmedForm;
  if (modelManaged) { expected.modelManaged = true; expected.modelManagedCallId = scope.callId; }
  else { delete expected.modelManaged; delete expected.modelManagedCallId; }
  if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "private",
    JSON.stringify({ ...expected, submittedFormFingerprint: fingerprint, confirmedSubmissionRevision: state.revision + 2,
      confirmedSubmissionFingerprint: fingerprint, ...(form ? { confirmedForm: { step: form.step, root: form.root } } : {}) }),
    state.revision + 1, lease)) throw new Error("Private sign-in was stopped.");
}

/** A model may request a bounded retry, but account data and all page handling stay private. */
export async function continuePrivateBrowserSignIn(scope: SavedBrowserScope, mode: PrivateLoginContinuationMode,
  options: { restart?: { revision: number; signal: AbortSignal } } = {}) {
  await owner(scope);
  if (scope.automationPrincipal !== undefined) throw new Error("Private sign-in needs its human owner.");
  let state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (mode === "retry" && options.restart && state?.challenge && ["account_required", "cancelled", "not_saved"].includes(state.phase)) {
    options.restart.signal.throwIfAborted();
    if (scope.automationReadOnly || state.revision !== options.restart.revision || state.operationPending || state.startupToken
      || state.cancellationPending || state.stoppingGeneration != null) {
      return { ok: false, code: "waiting_for_sign_in", message: "The private sign-in is not ready for another step." };
    }
    const expected = JSON.parse(state.challenge) as Challenge;
    if (expected.submittedFormFingerprint && expected.confirmedSubmissionRevision !== state.revision
      && expected.confirmedSubmissionFingerprint !== expected.submittedFormFingerprint) {
      return { ok: false, code: "sign_in_outcome_unconfirmed", message: "The previous private sign-in action is not confirmed. Do not repeat it or ask for the email again." };
    }
    if (expected.account) {
      await startPrivateBrowserLogin(scope, expected.origin, expected.account, state.revision);
    } else {
      // Cancellation may happen before the owner names an account. Restore
      // only the observed entry and let the private card bind the account.
      const recovery = expected.recovery ?? { origin: expected.origin, ...(expected.oidc ? { oidc: expected.oidc } : {}) };
      if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "available",
        JSON.stringify({ origin: expected.origin, account: "", recovery }), state.revision)) {
        return { ok: false, code: "waiting_for_sign_in", message: "The private sign-in is not ready for another step." };
      }
    }
    options.restart.signal.throwIfAborted();
    const prepared = await preparePrivateBrowserLoginForm(scope);
    if (expected.account && prepared.form.step === "browser") await checkPrivateBrowserLogin(scope, prepared.login.revision, true,
      { modelManaged: scope.callId !== undefined });
    options.restart.signal.throwIfAborted();
    const login = await savedBrowserLoginView(scope);
    return { ok: ["available", "private", "verifying", "ready"].includes(login.phase), code: "sign_in_restarted", login };
  }
  if (state?.phase === "cancelled") return SIGN_IN_CANCELLED;
  if (state?.phase !== "private" || !state.challenge || state.operationPending || state.startupToken
    || state.cancellationPending || state.stoppingGeneration != null) {
    return { ok: false, code: "waiting_for_sign_in", message: "The private sign-in is not ready for another step." };
  }
  const unconfirmed = () => ({ ok: false, code: "sign_in_outcome_unconfirmed",
    message: "The previous private sign-in action is not confirmed. Do not repeat it or ask for the email again." });
  // This only continues the private challenge. Any earlier ordinary-browser
  // outcome fence remains in place and still requires its own observation.
  const opened = await openSavedBrowserForOwner(scope);
  if (!opened.endpoints.cdpUrl) throw new Error("The private browser is unavailable.");
  state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state?.challenge || state.phase !== "private" || !state.selectedTarget || state.browserGeneration !== opened.browser.generation) {
    throw new Error("Private sign-in was stopped.");
  }
  const expected: Challenge = JSON.parse(state.challenge);
  challenge(expected.origin, expected.account);
  let action: PrivateLoginContinuation | null = null;
  for (let attempt = 0; attempt < 10; attempt++) {
    const result = await cookieCdp(opened.endpoints.cdpUrl, "Runtime.evaluate", {
      expression: privateLoginContinuationExpression({ ...expected, selection: selectedForm(state) }, mode), returnByValue: true
    }, undefined, AbortSignal.timeout(10_000), state.selectedTarget);
    action = (result?.result as { value?: PrivateLoginContinuation } | undefined)?.value ?? null;
    if (action || !opened.created) break;
    await delay(savedLoginTiming.continuationPollMs);
  }
  if (!action || !["email", "email_code", "resend", "code_ready"].includes(action.kind) || typeof action.shape !== "string" || action.shape.length > 12_000) {
    return { ok: false, code: "sign_in_method_unavailable", message: "The website does not currently offer that private sign-in step. Do not ask the person to re-enter their email." };
  }
  if (action.kind === "code_ready") return expected.submittedFormFingerprint
    ? { ok: true, code: "sign_in_code_required", message: "The website is already waiting for the email code. Enter only the code in the private sign-in card. Do not ask for the email again. Sign-in is not yet verified." }
    : unconfirmed();
  if (action.kind === "resend" && !expected.submittedFormFingerprint) return unconfirmed();
  const fingerprint = createHash("sha256").update(action.shape).digest("hex");
  if (!opened.created && expected.submittedFormFingerprint === fingerprint && !action.invalid
    && expected.confirmedSubmissionRevision !== state.revision) return unconfirmed();
  const lease = await memory.claimPrivateBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId,
    state.revision, state.browserGeneration, state.selectedTarget, fingerprint);
  if (!lease) throw new Error("Sign-in submission is already in progress.");
  try {
    await owner(scope);
    if (!await memory.privateBrowserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId,
      lease, state.revision + 1, state.browserGeneration, state.selectedTarget)) throw new Error("Private sign-in was stopped.");
    const result = await cookieCdp(opened.endpoints.cdpUrl, "Runtime.evaluate", {
      expression: privateLoginContinuationExpression({ ...expected, selection: selectedForm(state) }, mode, action.shape), returnByValue: true
    }, undefined, AbortSignal.timeout(10_000), state.selectedTarget);
    if ((result?.result as { value?: unknown } | undefined)?.value !== true) return unconfirmed();
    await confirmPrivateLoginSubmission(scope, lease, state, fingerprint);
    return { ok: true, code: "sign_in_progress", message: "The private sign-in step was submitted using the account already provided. Check the updated private card; do not ask for the email again. Sign-in is not yet verified." };
  } finally {
    await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, lease);
  }
}

/**
 * The card's "Sign in again": the owner restarts a sign-in they cancelled, or
 * one that ended unconfirmed, on the same website. The restarted card then runs
 * the ordinary sign-in, and its finish continues the paused task.
 */
export async function restartPrivateBrowserSignIn(scope: SavedBrowserScope, revision: number, signal: AbortSignal): Promise<SavedBrowserLoginView> {
  const tenant = await owner(scope);
  if (scope.automationPrincipal !== undefined) throw new Error("Private sign-in needs its human owner.");
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state?.challenge || state.revision !== revision || !["account_required", "cancelled", "not_saved"].includes(state.phase)) {
    return savedBrowserLoginView(scope);
  }
  if (!await settleCancelledPrivateBrowserLogin(scope, tenant.postgresUrl, state)) {
    throw new BrowserOpenPending("cancel_finishing", "The cancelled task is still stopping.");
  }
  const restarted = await continuePrivateBrowserSignIn(scope, "retry", { restart: { revision, signal } });
  if ("login" in restarted && restarted.login) return restarted.login as SavedBrowserLoginView;
  if (restarted.code === "sign_in_outcome_unconfirmed") throw new Error("The last sign-in step was not confirmed. Open Browser to check the website.");
  throw new BrowserOpenPending("sign_in_changed", "The sign-in changed. Try again.");
}

/** Give stopped automatic entry back to its owner without replaying a website action. */
export async function handoffPrivateBrowserLogin(scope: SavedBrowserScope, options: { expectedRevision?: number; waitForInput?: boolean } = {}): Promise<SavedBrowserLoginView> {
  await owner(scope);
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (!state?.challenge || !["private", "verifying"].includes(state.phase) || state.cancellationPending || state.operationPending
      || state.startupToken || state.stoppingGeneration != null || (options.expectedRevision !== undefined && state.revision !== options.expectedRevision)) return savedBrowserLoginView(scope);
    const expected = JSON.parse(state.challenge) as Challenge;
    if (!expected.modelManaged || (scope.callId && expected.modelManagedCallId && scope.callId !== expected.modelManagedCallId)) return savedBrowserLoginView(scope);
    delete expected.modelManaged; delete expected.modelManagedCallId;
    if (options.waitForInput) delete expected.confirmedSubmissionRevision;
    else if (state.phase === "private" && expected.confirmedSubmissionRevision === state.revision) expected.confirmedSubmissionRevision++;
    if (await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, options.waitForInput ? "private" : state.phase, JSON.stringify(expected), state.revision)) return savedBrowserLoginView(scope);
    // A passive card check may have released entry while this metadata write
    // raced it. Re-read the fenced state; never repeat a website action.
  }
  throw new Error("Sign-in state changed during handoff.");
}

/**
 * Ends this chat's private entry after the website rejected the details, when
 * the person asks for another way in. Their message ends the correction the
 * card was waiting for, so the browser goes back to the model. Entry with no
 * rejection, a newer submission, or a step still running is left alone.
 */
export async function endRejectedPrivateLogin(scope: SavedBrowserScope): Promise<boolean> {
  if (scope.automationPrincipal !== undefined) return false;
  await owner(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state?.challenge || state.phase !== "private" || !state.siteIntentToken || state.cancellationPending
    || state.operationPending || state.startupToken || state.stoppingGeneration != null) return false;
  const expected = JSON.parse(state.challenge) as Challenge;
  if (!expected.rejectedFormFingerprint || expected.confirmedSubmissionRevision === state.revision) return false;
  return memory.finishPrivateBrowserLoginIntent(scope.orgId, scope.sessionId, scope.principalId, state.siteIntentToken, "available", state.revision,
    new URL(expected.origin).hostname);
}

/** A stale rejection must not clear credentials filled by a newer submission. */
async function recoverRejectedPrivateForm(scope: SavedBrowserScope, state: memory.BrowserLoginSession, cdpUrl: string,
  form: LoginForm): Promise<{ revision: number; challenge: string } | null> {
  const generation = state.browserGeneration, target = state.selectedTarget;
  if (!state.challenge || generation === null || !target || !["private", "verifying"].includes(state.phase)) return null;
  const phase = state.phase === "verifying" ? "verifying" : "private";
  const token = await memory.claimBrowserLoginFormInspection(scope.orgId, scope.sessionId, scope.principalId,
    state.revision, generation, target, phase);
  if (!token) return null;
  const current = () => memory.privateBrowserLoginOperationCurrent(scope.orgId, scope.sessionId, scope.principalId,
    token, state.revision, generation, target, phase);
  try {
    if (!await current()) return null;
    const observed = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: selectedFormExpression(state), returnByValue: true },
      undefined, AbortSignal.timeout(10_000), target);
    const fresh = (observed?.result as { value?: LoginForm } | undefined)?.value;
    const expected: Challenge = JSON.parse(state.challenge);
    if (!fresh?.invalid || fresh.origin !== expected.origin || formFingerprint(fresh) !== formFingerprint(form) || !await current()) return null;
    expected.rejectedFormFingerprint = formFingerprint(fresh);
    bindSelectedForm(expected, state, fresh);
    delete expected.confirmedSubmissionRevision;
    await clearPasswordFields(cdpUrl, target);
    const challenge = JSON.stringify(expected);
    if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
      "private", challenge, state.revision, token)) return null;
    return { revision: state.revision + 1, challenge };
  } finally {
    await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token);
  }
}

/** End private entry when the submitted credential is no longer readable. The model decides what the page means. */
export async function checkPrivateBrowserLogin(scope: SavedBrowserScope, expectedRevision?: number | null, manuallyFinished = false,
  options: { modelManaged?: boolean } = {}): Promise<SavedBrowserLoginView> {
  await owner(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (!state?.challenge || !["private", "not_saved", "verifying"].includes(state.phase) || state.cancellationPending || state.stoppingGeneration != null
      || state.startupToken || state.operationPending || !state.selectedTarget
      || (expectedRevision !== undefined && state.revision !== expectedRevision)) return savedBrowserLoginView(scope);
  const expected = JSON.parse(state.challenge) as Challenge;
  if (state.phase === "private" && !manuallyFinished && expected.confirmedSubmissionRevision !== state.revision) return savedBrowserLoginView(scope);
  if (options.modelManaged && state.phase === "private") {
    if (!scope.callId) throw new Error("Runtime sign-in needs its current tool call.");
    if (!expected.modelManaged || expected.modelManagedCallId !== scope.callId) {
      // Publish the turn owner before releasing entry. Otherwise the card can
      // see a human handoff and enqueue a competing continuation after reload.
      expected.modelManaged = true; expected.modelManagedCallId = scope.callId;
      if (expected.confirmedSubmissionRevision === state.revision) expected.confirmedSubmissionRevision++;
      if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId,
        "private", JSON.stringify(expected), state.revision)) return savedBrowserLoginView(scope);
      return checkPrivateBrowserLogin(scope, state.revision + 1, manuallyFinished, options);
    }
  }
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (!active || active.generation !== state.browserGeneration || active.memberKey !== scope.principalId || active.privateLogin !== true) return savedBrowserLoginView(scope);
  const tabs = active.personEpoch == null ? [state.selectedTarget]
    : await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch);
  if (!tabs.includes(state.selectedTarget)) return savedBrowserLoginView(scope);
  const cdpUrl = await endpoint(scope);
  if (state.phase === "not_saved") {
    if (await observedAccountTargetMatches(scope, cdpUrl, undefined, state.selectedTarget, active, AbortSignal.timeout(15_000))) {
      await memory.retryBrowserLoginVerification(scope.orgId, scope.sessionId, scope.principalId, state.revision, active.generation, state.selectedTarget);
    }
    return savedBrowserLoginView(scope);
  }
  // Clearing a rejected password makes the page safe to inspect, but does not
  // finish credential entry. Keep the same owned form available for correction.
  const observed = await cookieCdp(cdpUrl, "Runtime.evaluate", { expression: selectedFormExpression(state), returnByValue: true },
    undefined, AbortSignal.timeout(10_000), state.selectedTarget);
  const form = (observed?.result as { value?: LoginForm } | undefined)?.value;
  if (form?.invalid === true && form.origin === expected.origin && ["email", "email_password", "password", "code", "fields"].includes(form.step)) {
    await recoverRejectedPrivateForm(scope, state, cdpUrl, form);
    return savedBrowserLoginView(scope);
  }
  if (state.phase === "verifying" && !manuallyFinished) return savedBrowserLoginView(scope);
  if (!manuallyFinished && expected.confirmedForm && form
    && (expected.confirmedForm.step === "email" ? ["password", "code"] : ["code"]).includes(form.step)
    && form.origin === expected.origin && formFingerprint(form) !== expected.submittedFormFingerprint) return savedBrowserLoginView(scope);
  if (await passwordFieldHoldsValue(cdpUrl, tabs, AbortSignal.timeout(15_000), { privateSignIn: true })) return savedBrowserLoginView(scope);
  if (manuallyFinished && expected.modelManaged && !options.modelManaged) {
    const handed = await handoffPrivateBrowserLogin(scope, { expectedRevision: state.revision });
    return handed.phase === "private" && handed.revision === state.revision + 1
      ? checkPrivateBrowserLogin(scope, handed.revision, true) : handed;
  }
  await memory.releasePrivateBrowserLogin(scope.orgId, scope.sessionId, scope.principalId, state.revision, active.generation, state.selectedTarget);
  return savedBrowserLoginView(scope);
}

const accountOriginMatches = (expected: Challenge, origin: string) => expected.origin === origin || expected.oidc?.applicationOrigin === origin;

/** Bind recovery to account identity without persisting credentials or tokens. */
export function browserTaskAccountBinding(value: string): string | null {
  const expected = JSON.parse(value) as Challenge;
  if (!expected.account || !expected.origin) return null;
  return createHash("sha256").update(JSON.stringify([expected.origin, expected.account.trim().toLowerCase(),
    expected.oidc?.applicationOrigin ?? null, expected.oidc?.clientId ?? null])).digest("hex");
}

/** Check the original task's recorded account authority and owned browser.
 * Website account identity is interpreted by the model from fresh page evidence. */
export async function browserTaskAccountContextCurrent(scope: SavedBrowserScope, sourceSessionId: string, binding: string,
  mode: "verify" | "continue" = "verify"): Promise<boolean> {
  await owner(scope);
  if (mode === "continue" && scope.automationReadOnly) return false;
  const source = await memory.browserLoginSession(scope.orgId, sourceSessionId, scope.principalId);
  if (!source?.challenge || !binding || browserTaskAccountBinding(source.challenge) !== binding) return false;
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (!active) throw new Error("The task browser is unavailable.");
  if (active.memberKey !== scope.principalId || active.personEpoch === null) return false;
  const targets = await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch);
  const pages = await cookieCdp(await endpoint(scope), "Target.getTargets", undefined, undefined, AbortSignal.timeout(10_000));
  if (!Array.isArray(pages?.targetInfos)) throw new Error("Browser targets unavailable.");
  if (!(pages.targetInfos as Array<{ targetId: string; type: string }>).some(page => page.type === "page" && targets.includes(page.targetId))) {
    throw new Error("The task browser page is unavailable.");
  }
  return true;
}

export async function completePrivateBrowserLogin(scope: SavedBrowserScope, expectedRevision?: number | null, observed?: { account: string; targetId: string; origin: string }): Promise<SavedBrowserLoginView> {
  return withBrowserCdpSession(() => completePrivateBrowserLoginInSession(scope, expectedRevision, observed));
}

async function completePrivateBrowserLoginInSession(scope: SavedBrowserScope, expectedRevision?: number | null, observed?: { account: string; targetId: string; origin: string }): Promise<SavedBrowserLoginView> {
  await owner(scope);
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (expectedRevision !== undefined && (state?.revision ?? null) !== expectedRevision) throw new Error("Sign-in request was fenced.");
  if (!state?.challenge || state.phase !== "verifying" || state.startupToken || state.cancellationPending || state.operationPending) throw new Error("There is no account verification to complete.");
  const expected: Challenge = JSON.parse(state.challenge);
  if (!observed || observed.account !== expected.account) throw new Error("The observed account does not match the requested account.");
  if (observed.targetId !== state.selectedTarget) {
    const browser = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
    const tabs = browser?.personEpoch != null && browser.generation === state.browserGeneration
      && browser.memberKey === scope.principalId && browser.privateLogin === true
      ? await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, browser.personEpoch) : [];
    if (!tabs.includes(observed.targetId)) throw new Error("The observed account tab is not owned by this chat.");
  }
  browserLoginTrace()?.stage("complete");
  if (!await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "checking", state.challenge, state.revision)) throw new Error("Sign-in state changed.");
  const signal = AbortSignal.timeout(45_000);
  let phase: memory.BrowserLoginPhase = "verifying";
  // Which check decided the phase. The model only sees account_not_confirmed.
  let decision = "account_not_recorded";
  let failure: unknown;
  let accountPageUrl: string | undefined;
  try {
    const cdpUrl = await endpoint(scope);
    const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
    if (!active || active.generation !== state.browserGeneration || active.memberKey !== scope.principalId || active.privateLogin !== true) {
      phase = "not_saved";
      decision = !active ? "no_active_browser" : active.generation !== state.browserGeneration ? "browser_generation_changed" : "browser_owner_changed";
    } else if (!await memory.touchCloudBrowser(scope.orgId, scope.sessionId, active.generation)) {
      // An idle sweep may already own this exact generation. Done must not
      // confirm an account on a browser that is being stopped.
      phase = "not_saved";
      decision = "browser_being_stopped";
    } else if (!await observedAccountTargetMatches(scope, cdpUrl, observed.origin, observed.targetId, active, signal, page => {
      if (!page.username && !page.password && !page.search && !page.hash) accountPageUrl = page.href;
    })) {
      phase = "verifying";
      decision = "account_tab_mismatch";
    } else if (state.siteLoginSite && state.siteIntentToken && state.siteIntentVersion !== null && state.browserGeneration !== null
        && await memory.touchCloudBrowser(scope.orgId, scope.sessionId, active.generation)
        /* The browser profile keeps the website's login, and a stop saves it, so
           nothing is copied and no second browser is opened to try a copy. The
           live account the page showed is what is confirmed. */
        && await memory.confirmBrowserLoginAccount(scope.orgId, scope.sessionId, scope.principalId, state.revision + 1,
          state.browserGeneration, state.siteLoginSite, state.siteIntentToken, state.siteIntentVersion, accountPageUrl)) {
      phase = "ready";
      decision = "confirmed";
    }
  } catch (cause) {
    failure = cause;
    decision = "error";
  }
  finally {
    browserEvent("sign_in.confirm_result", { phase, decision, website_host: new URL(expected.origin).hostname,
      has_site_intent: Boolean(state.siteIntentToken),
      ...(failure === undefined ? {} : { error_name: failure instanceof Error ? failure.name : typeof failure,
        error_message: failure instanceof Error ? failure.message : String(failure) }) });
    if (phase === "verifying") {
      await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, phase, state.challenge, state.revision + 1);
    } else if (phase !== "ready" && state.siteIntentToken) {
      await memory.finishPrivateBrowserLoginIntent(scope.orgId, scope.sessionId, scope.principalId, state.siteIntentToken, phase);
    }
  }
  return savedBrowserLoginView(scope);
}

async function observedAccountTargetMatches(scope: SavedBrowserScope, cdpUrl: string, observedOrigin: string | undefined,
  targetId: string, active: memory.CloudBrowser, signal: AbortSignal, onPage?: (page: URL) => void): Promise<boolean> {
  const tabs = active.personEpoch == null ? [targetId] : await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch);
  if (!tabs.includes(targetId) || await passwordFieldHoldsValue(cdpUrl, tabs, signal, { privateSignIn: true })) return false;
  const targets = await cookieCdp(cdpUrl, "Target.getTargets", undefined, undefined, signal);
  const target = (targets?.targetInfos as { type: string; targetId: string; url: string }[] | undefined)
    ?.find(tab => tab.type === "page" && tab.targetId === targetId);
  if (!target || !URL.canParse(target.url)) return false;
  const page = new URL(target.url);
  // Credential entry keeps its original origin fence. Account pages may live
  // elsewhere; the model judges that relationship from the website it inspected.
  if (page.protocol !== "https:" || observedOrigin !== undefined && page.origin !== observedOrigin) return false;
  onPage?.(page);
  return true;
}

export async function cancelPrivateBrowserLogin(scope: SavedBrowserScope): Promise<SavedBrowserLoginView> {
  const tenant = await owner(scope);
  const revision = await memory.fenceBrowserLoginCancellation(scope.orgId, scope.sessionId, scope.principalId);
  await cleanupCancelledPrivateBrowserLogin(scope, tenant.postgresUrl, revision);
  return savedBrowserLoginView(scope);
}

async function cleanupCancelledPrivateBrowserLogin(scope: SavedBrowserScope, postgresUrl: string, revision: number): Promise<void> {
  const { requestChatStop } = await import("./console-store.ts");
  const observed = await memory.withTenantDatabase(postgresUrl, () => memory.cloudBrowser(scope.orgId, scope.sessionId));
  const results = await Promise.allSettled([
    memory.withTenantDatabase(postgresUrl, () => requestChatStop(scope.orgId, scope.sessionId)),
    observed?.status === "creating" || (observed?.status === "stopped" && observed.browserId === null) ? Promise.reject(new Error("Browser creation or cleanup has not settled."))
      : memory.withTenantDatabase(postgresUrl, () => cloudBrowser.stopCloudBrowser(scope.orgId, scope.sessionId, observed ?? undefined))
  ]);
  if (results.every(result => result.status === "fulfilled") && results[0]?.status === "fulfilled" && results[0].value === "no_active_turn") {
    await memory.completeBrowserLoginCancellation(scope.orgId, scope.sessionId, scope.principalId, revision);
  }
}

/**
 * Finishes a cancellation whose cleanup was not confirmed when it was asked for,
 * because the stopped turn was still running or the browser stop failed. It
 * never asks a turn to stop, so a turn the person started after the cancel keeps
 * running. Returns whether the cancellation is settled.
 */
async function settleCancelledPrivateBrowserLogin(scope: SavedBrowserScope, postgresUrl: string, state: memory.BrowserLoginSession): Promise<boolean> {
  if (state.phase !== "cancelled" || !state.cancellationPending) return true;
  const { chatStoppedTurnEnded } = await import("./console-store.ts");
  if (!await memory.withTenantDatabase(postgresUrl, () => chatStoppedTurnEnded(scope.orgId, scope.sessionId))) return false;
  const observed = await memory.withTenantDatabase(postgresUrl, () => memory.cloudBrowser(scope.orgId, scope.sessionId));
  if (observed?.status === "creating" || (observed?.status === "stopped" && observed.browserId === null)) return false;
  await memory.withTenantDatabase(postgresUrl, () => cloudBrowser.stopCloudBrowser(scope.orgId, scope.sessionId, observed ?? undefined));
  return memory.completeBrowserLoginCancellation(scope.orgId, scope.sessionId, scope.principalId, state.revision);
}

/**
 * The owner opening the browser after cancelling a sign-in starts it fresh. The
 * cancel already stopped the task and closed this chat's browser, so only the
 * person's own request may lift it, and a new sign-in starts from the card.
 */
async function reopenCancelledBrowserForOwner(scope: SavedBrowserScope, postgresUrl: string, memberCountry: string | null): Promise<string | null> {
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (state?.phase !== "cancelled" || state.startupToken || state.stoppingGeneration != null) return null;
  if (!await settleCancelledPrivateBrowserLogin(scope, postgresUrl, state)) {
    throw new BrowserOpenPending("cancel_finishing", "The cancelled task is still stopping.");
  }
  const settled = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  if (settled?.phase !== "cancelled" || settled.cancellationPending) return null;
  if (settled?.challenge) {
    const expected = JSON.parse(settled.challenge) as Challenge;
    // Viewing the pane is fresh owner intent, but it is not outcome evidence.
    // Keep a cancelled submission fenced just as the card's retry does.
    if (expected.submittedFormFingerprint && expected.confirmedSubmissionRevision !== settled.revision
      && expected.confirmedSubmissionFingerprint !== expected.submittedFormFingerprint) {
      throw new Error("Website sign-in was not confirmed.");
    }
    if (expected.account) {
      await reopenStaleSignInForOwner(scope, settled, memberCountry);
      return null;
    }
  }
  if (settled?.phase !== "cancelled" || settled.cancellationPending
    || !await memory.transitionBrowserLoginSession(scope.orgId, scope.sessionId, scope.principalId, "available", null, settled.revision)) return null;
  return memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, false, cloudBrowser.cloudBrowserStartLeaseSeconds());
}

/**
 * Reopen private entry without exposing the restored profile to ordinary work.
 * The old account check is tied to a dead generation, so retire only that exact
 * intent and require a new account confirmation on the replacement browser.
 */
async function reopenStaleSignInForOwner(scope: SavedBrowserScope, current: memory.BrowserLoginSession, memberCountry: string | null) {
  if (!current.challenge || current.cancellationPending || current.stoppingGeneration != null || current.operationPending || current.startupToken) {
    throw new BrowserOpenPending("sign_in_changed", "Sign-in state changed.");
  }
  const expected = JSON.parse(current.challenge) as Challenge;
  if (expected.submittedFormFingerprint && expected.confirmedSubmissionRevision !== current.revision
    && expected.confirmedSubmissionFingerprint !== expected.submittedFormFingerprint) {
    throw new Error("Website sign-in was not confirmed.");
  }
  delete expected.submittedFormFingerprint; delete expected.confirmedSubmissionRevision; delete expected.confirmedSubmissionFingerprint;
  delete expected.modelManaged; delete expected.modelManagedCallId;
  let revision = current.revision;
  if (current.siteIntentToken) {
    if (!await memory.finishPrivateBrowserLoginIntent(scope.orgId, scope.sessionId, scope.principalId,
      current.siteIntentToken, "account_required", revision)) throw new BrowserOpenPending("sign_in_changed", "Sign-in state changed.");
    revision++;
  }
  const startup = await memory.beginPrivateBrowserStartup(scope.orgId, scope.sessionId, scope.principalId,
    JSON.stringify(expected), revision, false, {}, {}, new URL(expected.origin).hostname, null, 0, true);
  if (!startup) throw new BrowserOpenPending("sign_in_changed", "Sign-in state changed.");
  const opened = await openPrivateTarget(scope, expected, startup, memberCountry, undefined, "account_required");
  if (!opened) throw new BrowserOpenPending("sign_in_changed", "Sign-in state changed.");
  return opened;
}

/** This chat's live browser, as the owner may watch it while something else drives it. */
async function watchActiveBrowser(scope: SavedBrowserScope) {
  const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
  if (!active || active.memberKey !== scope.principalId) return null;
  const endpoints = await cloudBrowser.cloudBrowserEndpoints(active);
  return endpoints?.cdpUrl ? { browser: active, endpoints, created: false } : null;
}

interface SavedBrowserOpeningOptions {
  focusPrivateTarget?: boolean;
  captureImage?: boolean;
  timings?: BrowserStartupStages;
  imageTiming?: BrowserImageTiming;
  /**
   * The owner's own request to see the browser pane. Only it may watch a browser
   * another operation is driving. An explicit open without a health check may
   * also lift a sign-in the owner cancelled.
   */
  ownerViewing?: boolean;
  /**
   * The pane lost its line or its page stopped answering. The browser the provider
   * lists as active is checked by the lifecycle. Discarding page state needs an
   * explicit restart scope. Private sign-in retains its account and submission gate.
   */
  verifyResponsive?: boolean;
  restart?: "check" | "page" | "browser";
  signal?: AbortSignal;
}

export async function openSavedBrowserForOwner(scope: SavedBrowserScope, memberCountry: string | null = null, options?: SavedBrowserOpeningOptions) {
  return withBrowserCdpSession(() => openSavedBrowserForOwnerInSession(scope, memberCountry, options));
}

async function openSavedBrowserForOwnerInSession(scope: SavedBrowserScope, memberCountry: string | null, options?: SavedBrowserOpeningOptions) {
  const tenant = await owner(scope);
  if (options?.ownerViewing) {
    if (scope.automationPrincipal !== undefined) throw new Error("Private sign-in needs its human owner.");
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (!options.verifyResponsive && current?.challenge && current.phase === "verifying" && !current.startupToken && !await watchActiveBrowser(scope)) {
      return reopenStaleSignInForOwner(scope, current, memberCountry);
    }
  }
  // A private form has its own lease. Read checks never submit it, and an
  // explicit restart preserves the account gate and any uncertain submission.
  if (options?.ownerViewing && options.verifyResponsive) {
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (current?.phase === "private" && current.browserGeneration !== null && !current.cancellationPending) {
      const inspection = await memory.claimBrowserLoginFormInspection(scope.orgId, scope.sessionId, scope.principalId,
        current.revision, current.browserGeneration, current.selectedTarget, "private", cloudBrowser.cloudBrowserStartLeaseSeconds());
      if (!inspection) throw new BrowserOpenPending("sign_in_starting", "A sign-in step is running. Wait for it to finish before restarting the page.");
      try {
        const opened = await cloudBrowser.ensureCloudBrowser(scope.orgId, scope.sessionId, scope.principalId, memberCountry, inspection, options.timings,
          { verifyResponsive: { trigger: "pane", restart: options.restart ?? "check", signal: options.signal } });
        await rebindRestartedSignIn(scope, opened, inspection);
        return opened;
      } finally {
        await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, inspection);
      }
    }
  }
  let token = await memory.claimBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, false, cloudBrowser.cloudBrowserStartLeaseSeconds());
  // A viewer health check can be automatic. Only an explicit open may restart
  // cancelled work or resume the website's private sign-in state machine.
  if (token === null && options?.ownerViewing && !options.verifyResponsive) token = await reopenCancelledBrowserForOwner(scope, tenant.postgresUrl, memberCountry);
  if (token === null) {
    const current = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
    if (options?.verifyResponsive && (current?.operationPending || current?.startupToken)) {
      throw new BrowserOpenPending("sign_in_starting", "A browser or sign-in step is still running. Wait for it to finish, or stop the task before restarting its page.");
    }
    if (!current?.challenge || !["private", "verifying", "checking", "account_required"].includes(current.phase) || current.startupToken) {
      // Another operation, such as the agent's own script, holds the lease.
      // Watching the browser it drives needs no lease.
      const watched = options?.ownerViewing ? await watchActiveBrowser(scope) : null;
      if (watched !== null) return { browser: watched.browser, endpoints: watched.endpoints, created: false };
      throw new BrowserOpenPending("sign_in_starting", "The private browser is paused or still starting.");
    }
    const active = await memory.activeCloudBrowser(scope.orgId, scope.sessionId);
    if (active?.generation === current.browserGeneration) {
      const endpoints = await cloudBrowser.cloudBrowserEndpoints(active);
      const checked = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
      if (endpoints?.cdpUrl && checked?.revision === current.revision && ["private", "verifying", "checking", "account_required"].includes(checked.phase)) {
        if (options?.focusPrivateTarget) {
          if (checked.selectedTarget !== current.selectedTarget || checked.cancellationPending || checked.stoppingGeneration != null) {
            throw new Error("Sign-in card changed.");
          }
          /* A restart lost the private sign-in tab and could not open its new one. A read-only check opens it now.
             A selected tab this chat no longer owns is refused instead, and the pane's check repairs it. */
          if (!checked.selectedTarget && checked.phase === "private" && options.ownerViewing && !options.verifyResponsive) {
            return openSavedBrowserForOwnerInSession(scope, memberCountry, { ...options, verifyResponsive: true, restart: "check" });
          }
          if (!checked.selectedTarget || active.personEpoch !== null
            && !(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, active.personEpoch)).includes(checked.selectedTarget)) {
            throw new Error("Sign-in card changed.");
          }
          if (!await cookieCdp(endpoints.cdpUrl, "Target.activateTarget", { targetId: checked.selectedTarget }, undefined, AbortSignal.timeout(10_000))) {
            throw new Error("The private browser is unavailable.");
          }
        }
        return { browser: active, endpoints, created: false };
      }
    }
    if (options?.verifyResponsive) throw new BrowserOpenPending("sign_in_starting", "Private sign-in needs its owner to continue.");
    if (current.phase === "private") {
      const expected = JSON.parse(current.challenge) as Challenge;
      if (expected.submittedFormFingerprint && expected.confirmedSubmissionRevision !== current.revision) throw new Error("Website sign-in was not confirmed.");
      // A confirmed earlier press is history, not a pending action on the new tab.
      delete expected.submittedFormFingerprint; delete expected.confirmedSubmissionRevision;
      const startup = await memory.beginPrivateBrowserStartup(scope.orgId, scope.sessionId, scope.principalId, JSON.stringify(expected), current.revision, true);
      if (!startup) throw new Error("Sign-in state changed.");
      const opened = await openPrivateTarget(scope, expected, startup, memberCountry);
      if (!opened) throw new Error("Sign-in was cancelled.");
      return opened;
    }
    if (!options?.ownerViewing) throw new Error("The checking browser is unavailable.");
    const watched = await watchActiveBrowser(scope);
    if (watched !== null) return { browser: watched.browser, endpoints: watched.endpoints, created: false };
    return reopenStaleSignInForOwner(scope, current, memberCountry);
  }
  const signal = AbortSignal.timeout(45_000);
  let completed = false;
  try {
    const opened = await cloudBrowser.ensureCloudBrowser(scope.orgId, scope.sessionId, scope.principalId, memberCountry, token,
      options?.timings, options?.captureImage || options?.verifyResponsive
        ? { ...(options.captureImage ? { captureImage: true as const, imageTiming: options.imageTiming } : {}),
          ...(options.verifyResponsive ? { verifyResponsive: { trigger: "pane" as const, restart: options.restart ?? "check", signal: options.signal } } : {}) }
        : undefined);
    if (options?.signal?.aborted) throw new DOMException("The browser check was stopped.", "AbortError");
    await rebindRestartedSignIn(scope, opened, token);
    /* The browser is shared by this person's chats, so the first image is taken only from this chat's own tabs. */
    const ownTabs = !options?.captureImage || opened.created || opened.browser.personEpoch === null ? undefined
      : await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, opened.browser.personEpoch);
    const image = options?.captureImage && !opened.created && opened.recovery?.state !== "needed"
      ? timeBrowserStartup(options.timings, "image", () => captureCloudBrowserCurrentImage(opened.endpoints.cdpUrl, undefined, signal, options.imageTiming, ownTabs))
      : Promise.resolve(opened.initialImage ?? null);
    const initialImage = await image;
    await owner(scope);
    if (!await memory.completeBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token)) {
      throw new BrowserGenerationFenced("Browser operation was fenced.");
    }
    completed = true;
    return { ...opened, ...(initialImage === null ? {} : { initialImage }) };
  } finally {
    if (!completed) await memory.releaseBrowserLoginOperation(scope.orgId, scope.sessionId, scope.principalId, token);
  }
}

async function rebindRestartedSignIn(scope: SavedBrowserScope, opened: cloudBrowser.CloudBrowserReady, token: string): Promise<void> {
  const state = await memory.browserLoginSession(scope.orgId, scope.sessionId, scope.principalId);
  /* The stored state decides, not only this call's restart: an earlier restart may have lost
     the private tab and failed to open its new one, and no later check would restart anything. */
  const privateTabLost = state?.phase === "private" && state.challenge !== null && opened.browser.personEpoch !== null
    && (!state.selectedTarget || !(await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, opened.browser.personEpoch)).includes(state.selectedTarget));
  if (!opened.tabRestarted && !opened.replacedUnresponsive && !privateTabLost) return;
  if (state?.phase === "private") {
    await owner(scope);
    if (!await memory.privateBrowserRecoveryCurrent(scope.orgId, scope.sessionId, scope.principalId, token, opened.browser.generation)) {
      throw new BrowserGenerationFenced("Private sign-in changed while its page restarted.");
    }
  } else await assertSavedBrowserLease(scope, token);
  if (!state?.challenge || !["private", "verifying"].includes(state.phase) || opened.browser.personEpoch === null) return;
  const owned = await memory.cloudBrowserTabs(scope.orgId, scope.sessionId, opened.browser.personEpoch);
  // A different tab may have frozen. Keep a surviving private form in place.
  if (state.selectedTarget && owned.includes(state.selectedTarget)) return;
  const expected = JSON.parse(state.challenge) as Challenge;
  // Use a new entry page, never navigate a healthy tab that held other work.
  // Opening it neither submits credentials nor repeats the earlier submission.
  const created = opened.endpoints.cdpUrl === null ? null : await cookieCdp(opened.endpoints.cdpUrl, "Target.createTarget",
    { url: expected.oidc?.applicationOrigin ?? expected.origin, background: false });
  if (typeof created?.targetId !== "string") throw new BrowserOpenPending("sign_in_changed", "The sign-in page is not ready. Try checking it again.");
  await memory.recordCloudBrowserTab(scope.orgId, scope.sessionId, opened.browser.personEpoch, created.targetId);
  if (!await memory.selectBrowserLoginTarget(scope.orgId, scope.sessionId, scope.principalId, state.revision, opened.browser.generation, created.targetId,
    state.phase === "private" ? undefined : token)) throw new BrowserGenerationFenced("Sign-in changed while its page restarted.");
}
