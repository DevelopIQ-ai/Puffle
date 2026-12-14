import { after, NextResponse } from "next/server";
import { computerStartupTraceId, identifyComputerStartup, noteComputerStartupScope, timeComputerStartup, withComputerStartupDiagnostics } from "../../../../../agent/lib/computer-startup-diagnostics.ts";
import { sessionComputerOwner, sessionOwnerIdentity } from "@puffle/memory";
import { sessionCloudBrowserView, sessionComputerAdmissionEnabled, type ScreenRequest } from "../../../../../agent/lib/computer";
import { cloudBrowserControlUrl, cloudBrowserEnabled, noteCloudBrowserUse } from "../../../../../agent/lib/browser-cloud";
import { timeBrowserStartup, type BrowserStartupTiming } from "../../../../../agent/lib/browser-startup-timing";
import { withTenantBillingScope } from "../../../../../agent/lib/tenant-billing.ts";
import { computerHistoryForSession } from "../../../../../agent/lib/computer-log";
import { canManageOrgConfig, chatPermission, withConsoleOrgRequest, type ConsoleCaller, type ConsoleIncidentDiagnostics } from "@/lib/server/console";
import {
  admittedSessionComputerView,
  assertSessionComputerAdmission,
  withBilledBrowser,
  SessionComputerAdmissionError,
  SessionComputerOwnershipError
} from "../../../../../agent/lib/direct-computer-billing";
import { sessionComputerIdentity } from "../../../../../agent/lib/sandbox-scope";
import { incidentErrorDetail } from "../../../../../agent/lib/incident-classification";
import * as savedLogins from "../../../../../agent/lib/browser-saved-logins.ts";
import { browserLoginOwnerMatches } from "../../../../../agent/lib/browser-login-owner.ts";
import { BrowserLoginTrace, withBrowserLoginTrace, type BrowserLoginAction } from "../../../../../agent/lib/browser-login-telemetry.ts";
import { commitPendingLoginSave, discardPendingLoginSave, EnvVariableError, openSavedLogin, savedLoginNames, stagePendingLoginSave } from "../../../../../agent/lib/org-env-variables.ts";
import { envVariableActor } from "@/lib/server/env-variables";
import { capturePrivateLoginTelemetry, type PrivateLoginAction, type PrivateLoginStep } from "../../../../../agent/lib/private-login-telemetry.ts";
import { flushPostHogDiagnostics } from "../../../../../agent/lib/posthog-diagnostic-routing.ts";
import { resolveAutomationBrowserViewer, AutomationBrowserViewerUnavailable } from "../../../../../agent/lib/automation-browser-viewer.ts";
import { browserEvent, browserSwallowed, browserTraceId, literalScrubber, scrubBrowserTrace, withBrowserTrace } from "../../../../../agent/lib/browser-trace.ts";

const VIEWER_ATTEMPTS = 3;
const VIEWER_RETRY_MS = 250;
/* A machine Daytona stopped answers a wake as soon as it is started, while the
   person's logins and Chrome are still coming up behind the screen, so the
   viewer is not serving for a second or two after the url exists. A passive read
   asks about a screen that should already be there and stays short. */
const WAKE_VIEWER_MS = 20_000;
const WAKE_VIEWER_RETRY_MS = 1_000;
const BROWSER_PENDING_MESSAGES: Record<savedLogins.BrowserOpenPendingCode, string> = {
  cancel_finishing: "The cancelled task is still stopping. The browser opens when it has stopped.",
  sign_in_starting: "The browser is starting.",
  sign_in_changed: "The sign-in changed. Opening the browser again."
};
/** The pending reason of a browser that is on its way. Matched by name, so a mocked module still answers. */
function browserOpenPending(cause: unknown): savedLogins.BrowserOpenPendingCode | null {
  if (!(cause instanceof Error) || cause.name !== "BrowserOpenPending" || !("code" in cause)) return null;
  return typeof cause.code === "string" && Object.hasOwn(BROWSER_PENDING_MESSAGES, cause.code) ? cause.code as savedLogins.BrowserOpenPendingCode : null;
}
const routeLoadedAt = Date.now();
const routeLoadedUptimeMs = process.uptime() * 1_000;
/* `expose` returns the stages to a Preview pane that asked for them. The
   browser trace always records them. */
type BrowserRequestTiming = BrowserStartupTiming & { startedAt: number; expose: boolean };

/** Preview diagnostics include the auth wrapper and expose no request data. */
async function timedComputerRequest(request: Request, work: () => Promise<Response>): Promise<Response> {
  if (new URL(request.url).searchParams.get("screen") === "browser") return timedComputerRequestInner(request, work);
  return withComputerStartupDiagnostics(request.method === "POST" ? "POST" : "GET", async () => {
    const response = await timedComputerRequestInner(request, work);
    const traceId = computerStartupTraceId();
    if (traceId) response.headers.set("x-puffle-computer-startup-trace", traceId);
    return response;
  });
}

async function timedComputerRequestInner(request: Request, work: () => Promise<Response>): Promise<Response> {
  if (process.env.VERCEL_ENV !== "preview" || new URL(request.url).searchParams.get("browserTiming") !== "1") return work();
  const start = Date.now();
  const response = await work();
  response.headers.set("x-puffle-browser-route-timing", JSON.stringify({ start, end: Date.now(), moduleAge: start - routeLoadedAt, moduleLoadUptimeMs: routeLoadedUptimeMs }));
  return response;
}

/**
 * A verified session computer, for the console's computer pane.
 *
 * GET only describes it, because the console asks on every load and waking a
 * machine costs money: a computer that Daytona stopped for being idle reports
 * `asleep` and stays that way. POST opens the requested screen: a cloud browser
 * is reused or created, and a desktop request wakes its computer.
 *
 * The url is minted per request rather than stored: it expires, and the only
 * thing that should hold it is the iframe currently showing the screen.
 *
 * Desktop answers carry the machine's changelog. Browser-only requests return
 * the independent browser without waiting for the desktop or its history.
 */
export async function GET(request: Request) {
  if (new URL(request.url).searchParams.has("tabs")) return tabsOwnedByChat(request);
  // `driving` marks the pane's read as the person holding control of the
  // screen; only that counts as browser activity for the idle sweep.
  const driving = new URL(request.url).searchParams.get("driving") === "1";
  const screen = new URL(request.url).searchParams.get("screen") === "browser" ? "browser" : undefined;
  return timedComputerRequest(request, () => withConsoleOrgRequest(request,
    async (orgId, caller, diagnostics) => describe(orgId, caller, diagnostics, sessionIdFor(request), false, driving, screen),
    "/api/computer", noteComputerStartupScope
  ));
}

export async function POST(request: Request) {
  const loginAction = new URL(request.url).searchParams.get("login");
  if (loginAction !== null) return privateLogin(request, loginAction);
  const startedAt = performance.now();
  // `screen` is the header button the person pressed: `browser` puts chrome in
  // front, launching it when the desktop has none, and `desktop` clears the
  // windows off the desktop.
  const requested = new URL(request.url).searchParams.get("screen");
  const show = requested === "browser" || requested === "desktop" ? requested : undefined;
  /* The pane asks for this after its control line was lost. It carries no identity: the
     organization and the chat's owner come from the verified session as for any open. */
  const recovery = show === "browser" ? new URL(request.url).searchParams.get("recover") : null;
  const verifyResponsive = recovery === "lost" || recovery === "check" || recovery === "page" || recovery === "browser";
  // Automatic recovery checks and repairs in one request. The lifecycle still
  // requires two failed observations and chooses page or browser scope itself.
  const restart = recovery === "page" ? "page" : recovery === "lost" || recovery === "browser" ? "browser" : "check";
  const timing: BrowserRequestTiming | undefined = show === "browser"
    ? { startedAt, stages: {}, access: {}, scope: {},
      expose: process.env.VERCEL_ENV === "preview" && new URL(request.url).searchParams.get("browserTiming") === "1" }
    : undefined;
  // Only Vercel's edge supplies trusted geography, as on the Eve channel.
  const country = process.env.VERCEL === undefined ? null : request.headers.get("x-vercel-ip-country")?.trim().toLowerCase();
  const memberCountry = typeof country === "string" && /^[a-z]{2}$/.test(country) ? country : null;
  return timedComputerRequest(request, () => withConsoleOrgRequest(request,
    async (orgId, caller, diagnostics) => describe(orgId, caller, diagnostics, sessionIdFor(request), true, true, show, memberCountry, timing, verifyResponsive, restart, request.signal),
    "/api/computer",
    (stage, milliseconds) => {
      noteComputerStartupScope(stage, milliseconds);
      if (timing?.scope) timing.scope[stage] = milliseconds;
    }
  ));
}

/**
 * Which of the browser's tabs belong to this chat. Every chat of a person uses
 * one shared browser, and a pane must show only its own chat's tabs, so the pane
 * asks about the page targets it sees. Only the chat's owner is answered.
 */
async function tabsOwnedByChat(request: Request): Promise<Response> {
  return withConsoleOrgRequest(request, async (orgId, caller, diagnostics) => {
    const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
    const sessionId = sessionIdFor(request);
    if (sessionId === null || !cloudBrowserEnabled()) {
      return NextResponse.json({ ok: false, error: "A chat session is required." }, { status: 400, headers });
    }
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission !== "owner") {
      return NextResponse.json({ ok: false, error: permission === "none" || permission === "unclaimed" ? "not_found" : "read_only" }, { status: permission === "none" || permission === "unclaimed" ? 404 : 403, headers });
    }
    diagnostics.chat(sessionId, permission);
    const requested = (new URL(request.url).searchParams.get("tabs") ?? "").split(",")
      .filter(id => /^[A-Za-z0-9_-]{1,128}$/u.test(id)).slice(0, 64);
    const popupCandidates = (new URL(request.url).searchParams.get("popupTabs") ?? "").split(",")
      .filter(id => requested.includes(id)).slice(0, 64);
    try {
      const recovery = await resolveAutomationBrowserViewer({ orgId, sessionId, userId: caller.userId, clerkOrgId: caller.clerkOrgId });
      const { ownedCloudBrowserTabs } = await import("../../../../../agent/lib/browser-cloud-scope");
      let answer = await withTenantBillingScope(orgId, () => ownedCloudBrowserTabs(orgId, recovery?.scope.sessionId ?? sessionId, requested, popupCandidates));
      if (recovery?.kind === "recovery") {
        try {
          if (answer.owned.length > 0 && !await savedLogins.browserTaskAccountContextCurrent(recovery.scope, recovery.sourceSessionId, recovery.accountBinding)) {
            throw new AutomationBrowserViewerUnavailable("account_context_changed");
          }
        } catch (cause) {
          const { activeCloudBrowser } = await import("@puffle/memory");
          if (await activeCloudBrowser(orgId, recovery.scope.sessionId) !== null) throw cause;
          answer = { scoped: true, owned: [] };
        }
      }
      await recovery?.recheck();
      return NextResponse.json({ ok: true, ...(recovery && !answer.scoped ? { scoped: true, owned: [] } : answer) }, { headers });
    } catch (cause) {
      // The pane polls this; repeated identical failures are rate limited.
      browserSwallowed("viewer.tabs", undefined, { orgId, sessionId, memberId: `clerk:${caller.userId}` })(cause);
      return NextResponse.json({ ok: false, error: "Browser tabs are unavailable." }, { status: 409, headers });
    }
  }, "/api/computer");
}

const LOGIN_ACTIONS = new Set<string>(["prepare", "submit", "check", "start", "done", "cancel", "restart"]);
const PRIVATE_LOGIN_ACTIONS: readonly string[] = ["prepare", "submit", "submit_saved", "start", "check", "done", "cancel", "restart"];
type LoginFormReply = Awaited<ReturnType<typeof savedLogins.preparePrivateBrowserLoginForm>>;

async function privateLogin(request: Request, action: string): Promise<Response> {
  return withConsoleOrgRequest(request, async (orgId, caller, diagnostics) => {
    const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) {
      return NextResponse.json({ ok: false, error: "Invalid private sign-in request." }, { status: 403, headers });
    }
    const sessionId = sessionIdFor(request);
    // Metadata only: the trace never sees an email, password, code, token or page text.
    const trace = sessionId !== null && LOGIN_ACTIONS.has(action)
      ? new BrowserLoginTrace({ orgId, sessionId, memberId: `clerk:${caller.userId}` }, action as BrowserLoginAction)
      : undefined;
    try {
      if (sessionId === null || !cloudBrowserEnabled()) {
        trace?.reject("unavailable", 400);
        return NextResponse.json({ ok: false, error: "Private sign-in is unavailable." }, { status: 400, headers });
      }
      const permission = await chatPermission(orgId, caller, sessionId);
      if (permission !== "owner") {
        trace?.reject("read_only", 403);
        return NextResponse.json({ ok: false, error: "read_only" }, { status: 403, headers });
      }
      diagnostics.chat(sessionId, permission);
      const identity = await sessionOwnerIdentity(sessionId);
      const scope = { orgId, sessionId, principalId: `clerk:${caller.userId}` };
      if (!browserLoginOwnerMatches(identity, scope)) {
        trace?.reject("ownership_unverified", 403);
        return NextResponse.json({ ok: false, error: "Private browser ownership could not be verified." }, { status: 403, headers });
      }
      /* Card actions get a browser trace with the provider, CDP and stop steps
         beneath them. The prepare and check polls keep only their quiet-poll
         login events. */
      const polled = action === "prepare" || action === "check";
      const traced = <T,>(work: () => Promise<T>): Promise<T> => polled ? work()
        : withBrowserTrace({ scope: { orgId, sessionId, memberId: `clerk:${caller.userId}` }, source: `login.${action}` }, work);
      const run = <T,>(work: () => Promise<T>): Promise<T> => trace === undefined ? traced(work) : withBrowserLoginTrace(trace, () => traced(work));
      // What the sign-in event may say about this request: kinds and outcomes, never a value the person typed.
      const started = performance.now();
      const facts: { step?: PrivateLoginStep; website?: string; save?: "personal" | "organization" | "none";
        saveResult?: "saved" | "refused"; saveErrorCode?: string; secrets: string[] } = { secrets: [] };
      const report = (outcome: "succeeded" | "failed", cause?: unknown) => {
        if (!PRIVATE_LOGIN_ACTIONS.includes(action)) return;
        capturePrivateLoginTelemetry({
          orgId, memberId: caller.userId, sessionId, action: action as PrivateLoginAction, outcome,
          step: facts.step, website: facts.website, saveChoice: facts.save, saveResult: facts.saveResult,
          saveErrorCode: facts.saveErrorCode, durationMs: Math.round(performance.now() - started), cause, secrets: facts.secrets
        });
        // The route may finish before the event leaves, so ask for it to be flushed after the response.
        try { after(flushPostHogDiagnostics); } catch { /* Outside a request there is nothing to defer. */ }
      };
      /** Saves a held login once the website confirmed the account, and drops it when the sign-in ended without one. */
      const settlePendingSave = async (login: savedLogins.SavedBrowserLoginView) => {
        if (login.website === null) return undefined;
        const host = new URL(login.website).hostname;
        // Only a cancelled sign-in drops the held login. "not_saved" is retryable: the
        // account was confirmed but copying the session failed, and a retry can still
        // reach ready. The held login then waits, and expires on its own.
        if (login.phase === "cancelled") {
          await discardPendingLoginSave(orgId, caller.userId, sessionId, host).catch(() => undefined);
          return undefined;
        }
        if (login.phase !== "ready") return undefined;
        try {
          const done = await commitPendingLoginSave(orgId, envVariableActor(caller), sessionId, host);
          return done === null ? undefined : { ok: true as const, scope: done.scope, names: done.names };
        } catch (cause) {
          await discardPendingLoginSave(orgId, caller.userId, sessionId, host).catch(() => undefined);
          return { ok: false as const, error: cause instanceof EnvVariableError ? cause.code : "save_failed" };
        }
      };
      try {
        if (action === "cancel") {
          const login = await run(() => savedLogins.cancelPrivateBrowserLogin(scope));
          // A cancelled sign-in saves nothing.
          await discardPendingLoginSave(orgId, caller.userId, sessionId).catch(() => undefined);
          report("succeeded");
          trace?.note({ phaseAfter: login.phase, revisionAfter: login.revision, website: login.website ?? undefined });
          trace?.finish(200);
          return NextResponse.json({ ok: true, login }, { headers });
        }
        const { browserLoginSession } = await import("@puffle/memory");
        const state = await browserLoginSession(orgId, sessionId, scope.principalId);
        const admittedRevision = state?.revision ?? null;
        if (action === "done" && state?.phase !== "private") throw new Error("There is no private sign-in to complete.");
        const computerOwner = await sessionComputerOwner(sessionId);
        if (computerOwner?.tenantId !== orgId || !sessionComputerAdmissionEnabled()) {
          trace?.reject("ownership_unverified", 403);
          return NextResponse.json({ ok: false, error: "Private browser ownership could not be verified." }, { status: 403, headers });
        }
        // Everything between here and the start of the work is the billing lease.
        trace?.mark("lease");
        const result = await run(() => withBilledBrowser(sessionComputerIdentity(orgId, sessionId, computerOwner.generation), () =>
          withTenantBillingScope(orgId, async () => {
            trace?.mark("work");
            if (action === "submit" || action === "submit_saved" || action === "start" || action === "done") {
              await noteCloudBrowserUse(orgId, sessionId).catch(() => undefined);
            }
            // The person's saved logins for this chat: their own and the organization's.
            const variableScope = { orgId, memberId: caller.userId };
            if (action === "prepare") {
              const prepared = { ...await savedLogins.preparePrivateBrowserLoginForm(scope), canManageOrganization: canManageOrgConfig(caller) };
              const { step, website } = prepared.form;
              if (website === null || (step !== "email" && step !== "password" && step !== "email_password" && step !== "browser")) return prepared;
              // Names only: whether this site has a saved login the card can use.
              // Only the step that names the account may use a login saved on a sibling host of the same domain.
              const found = await savedLoginNames(variableScope, new URL(website).hostname, { siblings: step === "browser" }).catch(() => null);
              // The "browser" step only needs the account, so a login saved without an email cannot answer it.
              const choices = step === "browser" ? found?.choices.filter(choice => choice.email !== null) : found?.choices;
              return choices === undefined || choices.length === 0 ? prepared : { ...prepared, form: { ...prepared.form, savedLogin: { choices } } };
            }
            if (action === "submit_saved") {
              if (!request.headers.get("content-type")?.startsWith("application/json")) throw new Error("Invalid sign-in request.");
              const text = await request.text();
              if (text.length > 32_000) throw new Error("Invalid sign-in request.");
              const body = JSON.parse(text);
              if (!body || Object.keys(body).some(key => !["token", "scope"].includes(key)) || typeof body.token !== "string"
                || (body.scope !== undefined && body.scope !== "personal" && body.scope !== "organization")) throw new Error("Invalid sign-in request.");
              const info = await savedLogins.privateLoginFormInfo(scope, body.token).catch(() => undefined);
              facts.step = info?.step; facts.website = info?.host;
              // With a personal and an organization login saved, the person says which one.
              const signedIn = await savedLogins.submitSavedBrowserLoginForm(scope, body.token, async (host, formStep) => {
                const login = await openSavedLogin(variableScope, host, body.scope, { siblings: formStep === "browser" });
                // The opened login never enters this request's browser trace.
                if (login !== null) scrubBrowserTrace(literalScrubber([login.password, ...(login.email === null ? [] : [login.email])]));
                return login;
              });
              report("succeeded");
              return signedIn;
            }
            if (action === "submit") {
              if (!request.headers.get("content-type")?.startsWith("application/json")) throw new Error("Invalid sign-in request.");
              const text = await request.text();
              if (text.length > 32_000) throw new Error("Invalid sign-in request.");
              const body = JSON.parse(text);
              if (!body || Object.keys(body).some(key => !["token", "credential", "save"].includes(key))
                || typeof body.token !== "string") throw new Error("Invalid sign-in request.");
              const save = body.save;
              if (save !== undefined && (!save || typeof save !== "object" || Object.keys(save).some(key => key !== "scope")
                || (save.scope !== "personal" && save.scope !== "organization"))) throw new Error("Invalid sign-in request.");
              facts.save = save?.scope ?? "none";
              facts.secrets = ["email", "password", "passcode"].flatMap(key => typeof body.credential?.[key] === "string" ? [body.credential[key] as string] : [])
                .concat(Array.isArray(body.credential?.fields) ? body.credential.fields.filter((value: unknown): value is string => typeof value === "string" && value.length > 0) : []);
              // What the person typed never enters this request's browser trace.
              scrubBrowserTrace(literalScrubber(facts.secrets));
              const token = await savedLogins.refreshPrivateBrowserLoginFormToken(scope, body.token);
              // Read the site from the sealed token before the credential is typed into it.
              const info = await savedLogins.privateLoginFormInfo(scope, token).catch(() => undefined);
              facts.step = info?.step; facts.website = info?.host;
              if (save !== undefined && info === undefined) throw new Error("Sign-in card expired.");
              const host = save === undefined ? null : info!.host;
              const submitted = await savedLogins.submitPrivateBrowserLoginForm(scope, token, body.credential);
              if (host === null) { report("succeeded"); return submitted; }
              // "Save for future sessions": the person asked for it. It is held until
              // the website confirms the account, so a mistyped password never
              // replaces a login that works. A refusal never undoes the sign-in.
              const typed: { email?: string; password?: string } = {};
              if (typeof body.credential?.email === "string") typed.email = body.credential.email.trim();
              if (typeof body.credential?.password === "string") typed.password = body.credential.password;
              if (typed.email === undefined && typed.password === undefined) { report("succeeded"); return submitted; }
              try {
                await stagePendingLoginSave(orgId, envVariableActor(caller), sessionId, { host, scope: save.scope, ...typed });
                facts.saveResult = "saved";
                report("succeeded");
                return { ...submitted, saved: { ok: true, scope: save.scope, pending: true } };
              } catch (cause) {
                const code = cause instanceof EnvVariableError ? cause.code : "save_failed";
                facts.saveResult = "refused"; facts.saveErrorCode = code;
                report("succeeded");
                return { ...submitted, saved: { ok: false, error: code } };
              }
            }
            if (action === "start") {
              const body = await request.json();
              if (!body || Object.keys(body).some(key => !["website", "account"].includes(key))
                || typeof body.website !== "string" || typeof body.account !== "string") throw new Error("Invalid sign-in request.");
              const started = await savedLogins.startPrivateBrowserLogin(scope, body.website, body.account, admittedRevision);
              report("succeeded");
              return started;
            }
            if (action === "restart") {
              // "Sign in again" on a cancelled or unconfirmed sign-in, fenced to the revision the card saw.
              if (admittedRevision === null) throw new Error("There is no sign-in to restart.");
              const login = await savedLogins.restartPrivateBrowserSignIn(scope, admittedRevision, request.signal);
              report("succeeded");
              return login;
            }
            if (action === "check" || action === "done") {
              const login = action === "check"
                ? await savedLogins.checkPrivateBrowserLogin(scope, admittedRevision)
                : await savedLogins.checkPrivateBrowserLogin(scope, admittedRevision, true);
              const saved = await settlePendingSave(login);
              // A successful read is not a successful website sign-in.
              if (login.phase === "ready") report("succeeded");
              return saved === undefined ? { login } : { login, saved };
            }
            throw new Error("Invalid sign-in request.");
          })));
        const reply = action === "prepare" || action === "submit" || action === "submit_saved" ? { ok: true, ...(result as LoginFormReply) }
          : action === "check" || action === "done" ? { ok: true, ...(result as { login: savedLogins.SavedBrowserLoginView; saved?: unknown }) }
          : { ok: true, login: result as savedLogins.SavedBrowserLoginView };
        trace?.note({ phaseAfter: reply.login.phase, revisionAfter: reply.login.revision, website: reply.login.website ?? undefined,
          ...("form" in reply ? { formStep: reply.form.step, formInvalid: reply.form.invalid === true } : {}) });
        trace?.finish(200);
        return NextResponse.json(reply, { headers });
      } catch (cause) {
        report("failed", cause);
        const pending = browserOpenPending(cause);
        if (pending !== null) {
          trace?.fail(cause, 409);
          return NextResponse.json({ ok: false, error: BROWSER_PENDING_MESSAGES[pending], code: pending, retryable: true }, { status: 409, headers });
        }
        const admission = cause instanceof SessionComputerAdmissionError || cause instanceof SessionComputerOwnershipError;
        const code = trace?.fail(cause, 409, admission ? "admission_failed" : undefined) ?? "unknown";
        diagnostics.error({ code });
        // The code is a fixed enum. The card maps it to a specific message.
        const unstarted = cause instanceof Error && "credentialSubmissionNotStarted" in cause && cause.credentialSubmissionNotStarted === true;
        return NextResponse.json({ ok: false, error: "Private sign-in could not finish. Check the browser and try again.", code,
          ...(unstarted ? { credentialSubmissionNotStarted: true } : {}) }, { status: 409, headers });
      }
    } catch (cause) {
      // The permission checks above throw to the console wrapper, which answers 503. Keep that, and record why.
      trace?.fail(cause, 503);
      throw cause;
    } finally {
      trace?.abandon();
    }
  }, "/api/computer");
}

/**
 * Daytona is a third party in the request path, so it can be down or slow while
 * the rest of the console is fine. Letting that escape the handler turns one
 * unavailable pane into a page-wide "A server error occurred", so it is caught
 * and answered as a sentence the pane can print next to the chat.
 */
function sessionIdFor(request: Request): string | null {
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  if (sessionId === null || sessionId.length === 0 || sessionId.length > 200 || !/^[\x21-\x7e]+$/.test(sessionId)) {
    return null;
  }
  return sessionId;
}

async function describe(
  orgId: string,
  caller: ConsoleCaller,
  diagnostics: ConsoleIncidentDiagnostics,
  sessionId: string | null,
  wake: boolean,
  engaged: boolean,
  show?: ScreenRequest,
  memberCountry: string | null = null,
  timing?: BrowserRequestTiming,
  verifyResponsive = false,
  restart: "check" | "page" | "browser" = "check",
  signal?: AbortSignal
): Promise<Response> {
  const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" };
  if (sessionId === null) {
    return NextResponse.json({ ok: false, error: "A chat session is required to view its computer." }, { status: 400, headers });
  }
  try {
    const permissionStarted = performance.now();
    if (timing?.access !== undefined) timing.access.authMs = permissionStarted - timing.startedAt;
    const permission = await timeComputerStartup("puffle", "permission.read", () => chatPermission(orgId, caller, sessionId));
    if (timing?.access !== undefined) timing.access.permissionMs = performance.now() - permissionStarted;
    if (permission === "none" || permission === "unclaimed") {
      return NextResponse.json({ ok: false, error: "This chat has no available computer." }, { status: 404, headers });
    }
    if (permission !== "owner") {
      return NextResponse.json({ ok: false, error: "read_only" }, { status: 403, headers });
    }
    diagnostics.chat(sessionId, permission);
    const cloud = cloudBrowserEnabled();
    const recovery = cloud && show === "browser"
      ? await resolveAutomationBrowserViewer({ orgId, sessionId, userId: caller.userId, clerkOrgId: caller.clerkOrgId }) : null;
    const computerSessionId = recovery?.scope.sessionId ?? sessionId;
    const ownerStarted = performance.now();
    const owner = await timeComputerStartup("puffle", "owner.read", () => sessionComputerOwner(computerSessionId));
    if (timing?.access !== undefined) timing.access.ownerMs = performance.now() - ownerStarted;
    if (owner === null || owner.tenantId !== orgId) {
      return NextResponse.json({ ok: false, error: "This chat has no available computer." }, { status: 404, headers });
    }
    if (!sessionComputerAdmissionEnabled()) {
      return NextResponse.json({ ok: false, error: "Session computers are not activated yet." }, { status: 409, headers });
    }
    const identity = sessionComputerIdentity(orgId, computerSessionId, owner.generation);
    identifyComputerStartup({ orgId, sessionId: computerSessionId });
    // The cloud browser has its own viewer. Opening it must not wait for the
    // VM lookup, noVNC signing/probes, or the desktop's unused changelog.
    const openBrowserScreen = async (): Promise<Response> => {
      const admissionStarted = performance.now();
      await assertSessionComputerAdmission(identity);
      if (timing?.access !== undefined) timing.access.admissionMs = performance.now() - admissionStarted;
      const billingStarted = performance.now();
      // A click renews the session's billing interval without acquiring Daytona.
      // Passive reads describe the browser or its recording without provisioning.
      let browser = wake && recovery?.kind !== "run"
        ? await withBilledBrowser(identity, () => withTenantBillingScope(orgId, async () => {
          if (timing !== undefined) {
            const accessFinished = performance.now();
            timing.stages.access = accessFinished - timing.startedAt;
            if (timing.access !== undefined) timing.access.billingMs = accessFinished - billingStarted;
          }
          const profileOwner = await timeBrowserStartup(timing?.stages, "lookup", () => sessionOwnerIdentity(computerSessionId));
          const scope = recovery?.scope ?? { orgId, sessionId, principalId: `clerk:${caller.userId}` };
          if (!recovery && !browserLoginOwnerMatches(profileOwner, scope)) {
            throw new SessionComputerOwnershipError();
          }
          if (timing !== undefined) timing.image = {};
          const opened = await savedLogins.openSavedBrowserForOwner(scope, memberCountry, {
            focusPrivateTarget: recovery === null,
            ownerViewing: recovery === null,
            captureImage: false,
            timings: timing?.stages,
            imageTiming: timing?.image,
            ...(verifyResponsive ? { verifyResponsive: true, restart, signal } : {})
          });
          return { url: opened.endpoints.liveUrl, expiresAt: opened.browser.providerTimeoutAt?.toISOString() ?? null, generation: opened.browser.personEpoch ?? opened.browser.generation,
            controlUrl: cloudBrowserControlUrl(opened.endpoints), ...(opened.initialImage === undefined ? {} : { initialImage: opened.initialImage }),
            ...(opened.recovery === undefined ? {} : { recovery: opened.recovery }) };
        }))
        : await sessionCloudBrowserView(identity, engaged);
      if (recovery?.kind === "recovery") {
        try {
          if (browser !== null && !await savedLogins.browserTaskAccountContextCurrent(recovery.scope, recovery.sourceSessionId, recovery.accountBinding)) {
            throw new AutomationBrowserViewerUnavailable("account_context_changed");
          }
        } catch (cause) {
          if (wake) throw cause;
          const { activeCloudBrowser } = await import("@puffle/memory");
          if (await activeCloudBrowser(orgId, recovery.scope.sessionId) !== null) throw cause;
          browser = null;
        }
      }
      await recovery?.recheck();
      await assertSessionComputerAdmission(identity);
      const login = recovery ? undefined : await timeBrowserStartup(timing?.stages, "login_view",
        () => savedLogins.savedBrowserLoginView({ orgId, sessionId, principalId: `clerk:${caller.userId}` }));
      if (timing !== undefined) {
        const measured = Object.values(timing.stages).reduce((sum, ms) => sum + ms, 0);
        timing.stages.server_total = performance.now() - timing.startedAt;
        timing.stages.server_other = Math.max(0, timing.stages.server_total - measured);
      }
      const traceId = browserTraceId();
      const traced = browser === null ? null : { ...browser, ...(traceId === undefined ? {} : { traceId }) };
      return NextResponse.json({
        ok: true,
        // Desktop availability is unknown on a browser-only read. Selecting
        // Computer requests its full view independently.
        computer: { state: "unavailable", name: null, url: null, expiresAt: null, browser: traced !== null && timing?.expose === true ? { ...traced, startupTiming: { stages: timing.stages, access: timing.access, scope: timing.scope, image: timing.image } } : traced },
        ...(recovery ? {} : { login }),
        history: []
      }, { headers });
    };
    if (cloud && show === "browser") {
      if (!wake) return await openBrowserScreen();
      return await withBrowserTrace({ scope: { orgId, sessionId: computerSessionId, memberId: `clerk:${caller.userId}` }, source: "viewer.open",
        fields: { recovery: recovery !== null, chat_id_requested: computerSessionId === sessionId ? undefined : sessionId } }, async () => {
        try { return await openBrowserScreen(); }
        finally { if (timing !== undefined) browserEvent("viewer.startup_timing", startupTimingFields(timing)); }
      });
    }
    /* Someone watching only needs the screen, so a wake for the pane hands it
       over as soon as it is serving and leaves the logins and Chrome arriving on
       it. Anything that drives the browser still waits for the browser. */
    // The screen is answered as soon as it is up; chrome is raised or cleared
    // on it after the response, where the person watches it happen.
    const view = await admittedSessionComputerView(identity, {
      wake,
      browser: "behind",
      show,
      defer: (work) => after(() => work),
      engaged
    });
    // Preserve a pending cloud browser's null URL; omission means local Chrome.
    const computer = cloud ? { ...view, browser: view.browser ?? null } : view;
    // The provider-hosted browser is usable independently of the VM viewer.
    // Probe the VM even with a cloud browser, but do not spend the extended
    // wake window blocking an already usable browser sign-in screen.
    if (computer.url !== null && !await timeComputerStartup("puffle", "viewer.readiness", () => viewerReady(computer.url!, wake && computer.browser?.url == null))) {
      if (computer.browser !== undefined) {
        return NextResponse.json({
          ok: true,
          computer: { ...computer, state: "unavailable", url: null, expiresAt: null },
          history: await computerHistoryForSession(orgId, sessionId)
        }, { headers });
      }
      diagnostics.error({ code: wake ? "viewer_unreachable_after_wake" : "viewer_unreachable" });
      return NextResponse.json(
        { ok: false, error: wake ? "The computer did not wake. Try again in a moment." : "Cannot reach the computer right now." },
        { status: 503, headers }
      );
    }
    const login = cloud
      ? await timeComputerStartup("puffle", "saved_logins.read", () => savedLogins.savedBrowserLoginView({ orgId, sessionId, principalId: `clerk:${caller.userId}` })) : undefined;
    return NextResponse.json({ ok: true, computer: { ...computer, startupTraceId: computerStartupTraceId() }, login, history: await timeComputerStartup("puffle", "history.read", () => computerHistoryForSession(orgId, sessionId)) }, { headers });
  } catch (cause) {
    if (cause instanceof AutomationBrowserViewerUnavailable) {
      browserEvent("viewer.recovery_unavailable", { reason: cause.code, wake }, { orgId, sessionId });
      if (cause.code === "run_browser_starting" || cause.code === "run_not_started") return NextResponse.json({
        ok: false, error: "The agent's browser is starting.", code: cause.code, retryable: true
      }, { status: 409, headers });
      return NextResponse.json({ ok: false, error: cause.message }, { status: 409, headers });
    }
    // A browser that is on its way is not a failure: the pane keeps waiting and asks again.
    const pending = browserOpenPending(cause);
    if (pending !== null) {
      return NextResponse.json({ ok: false, error: BROWSER_PENDING_MESSAGES[pending], code: pending, retryable: true }, { status: 409, headers });
    }
    // Another of this person's browser requests held the sign-in lock past its timeout. The next read gets it.
    if (cause instanceof Error && "code" in cause && cause.code === "55P03") {
      console.warn("computer read waited out the browser sign-in lock", { orgId, wake });
      return NextResponse.json({ ok: false, error: "The browser is busy. Puffle is checking again.", code: "browser_busy", retryable: true }, { status: 409, headers });
    }
    if (cause instanceof SessionComputerAdmissionError) {
      return NextResponse.json({ ok: false, error: "Session computers are not activated yet." }, { status: 409, headers });
    }
    if (cause instanceof SessionComputerOwnershipError) {
      return NextResponse.json({ ok: false, error: "This chat has no available computer." }, { status: 404, headers });
    }
    console.error("computer unavailable", { orgId, wake, cause });
    if (show === "browser") browserSwallowed("viewer.describe", undefined, { orgId, sessionId })(cause);
    diagnostics.error(incidentErrorDetail(cause) ?? { code: "computer_describe_failed" });
    try { after(flushPostHogDiagnostics); } catch { }
    // The browser has no computer to wake. Its pane retries quietly on this answer.
    if (show === "browser") {
      return NextResponse.json({ ok: false, error: "The browser could not open. Try again.", code: "browser_open_failed" }, { status: 503, headers });
    }
    return NextResponse.json(
      { ok: false, error: wake ? "The computer did not wake. Try again in a moment." : "Cannot reach the computer right now." },
      { status: 503, headers }
    );
  }
}

/** The pane's startup stages as flat numeric fields for the trace. */
function startupTimingFields(timing: BrowserRequestTiming): Record<string, number | string | undefined> {
  const fields: Record<string, number | string | undefined> = {};
  for (const [stage, ms] of Object.entries(timing.stages)) fields[`stage_ms_${stage}`] = Math.round(ms);
  for (const [stage, ms] of Object.entries(timing.access ?? {})) fields[`access_${stage.replace(/Ms$/u, "")}_ms`] = Math.round(ms);
  for (const [stage, ms] of Object.entries(timing.scope ?? {})) fields[`scope_${stage}_ms`] = Math.round(ms);
  const image = timing.image;
  if (image !== undefined) {
    fields.image_outcome = image.outcome;
    for (const [stage, ms] of Object.entries(image)) if (typeof ms === "number") fields[`image_${stage.replace(/Ms$/u, "")}_ms`] = Math.round(ms);
  }
  fields.server_total_ms = Math.round(performance.now() - timing.startedAt);
  return fields;
}

async function viewerReady(url: string, wake: boolean): Promise<boolean> {
  const deadline = Date.now() + WAKE_VIEWER_MS;
  for (let attempt = 0; wake ? Date.now() < deadline : attempt < VIEWER_ATTEMPTS; attempt += 1) {
    try {
      const response = await timeComputerStartup("http", "viewer.http_probe", () => fetch(`${url}/vnc.html`, { cache: "no-store", signal: AbortSignal.timeout(5_000) }));
      await response.body?.cancel();
      if (response.ok) return true;
    } catch {}
    const delay = wake ? WAKE_VIEWER_RETRY_MS : VIEWER_RETRY_MS;
    if (wake ? Date.now() + delay < deadline : attempt + 1 < VIEWER_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return false;
}
