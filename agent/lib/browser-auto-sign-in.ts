import {
  checkPrivateBrowserLogin,
  handoffPrivateBrowserLogin,
  openPrivateSignInPage,
  preparePrivateBrowserLoginForm,
  PrivateLoginBusyError,
  releaseAbandonedPrivateLogin,
  submitSavedBrowserLoginForm,
  type PrivateBrowserLoginForm,
  type SavedBrowserLoginView,
  type SavedBrowserScope
} from "./browser-saved-logins.ts";
import type { EnvVariableScope } from "./env-variable-contract.ts";
import { classifyBrowserLoginFailure } from "./browser-login-telemetry.ts";
import { transientReadFailureCode } from "./connection-errors.ts";
import { browserEvent, browserStep, browserSwallowed, literalScrubber, scrubBrowserTrace } from "./browser-trace.ts";
import {
  openSavedLogin,
  recordSavedLoginRejection,
  savedLoginNames,
  savedLoginRecentlyRejected,
  type EnvVariableRuntimeScope,
  type SavedLoginChoice,
  type SavedLoginLookup,
  type SavedLoginNames
} from "./org-env-variables.ts";

export type AutoSignInFailure =
  | "no_saved_login"
  | "choose_login"
  | "needs_code"
  | "rejected"
  | "recently_rejected"
  | "retry_limit"
  | "not_ready"
  | "temporarily_unavailable"
  | "timeout"
  | "failed";

export type AutoSignInOutcome =
  | { ok: true; host?: string }
  | {
    ok: false;
    reason: AutoSignInFailure;
    host?: string;
    /** What threw, for a failure that is not one of the named stops. */
    cause?: unknown;
    /** Every value this attempt opened, so a report of the cause can drop any that repeats one. */
    secrets?: string[];
    /** The last form this attempt read, so the card the person gets can be named. */
    step?: PrivateBrowserLoginForm["step"];
  };

export interface AutoSignInDependencies {
  handOff?: (scope: SavedBrowserScope, options?: { waitForInput?: boolean }) => Promise<unknown>;
  prepare?: (scope: SavedBrowserScope) => Promise<{ login: SavedBrowserLoginView; form: PrivateBrowserLoginForm }>;
  submitSaved?: typeof submitSavedBrowserLoginForm;
  check?: (scope: SavedBrowserScope) => Promise<SavedBrowserLoginView>;
  /** Cancels a sign-in to this website that another chat left open. True when it cancelled one. */
  /** Clicks the site's plain sign-in link when its page shows no form. True when it clicked one. */
  openSignInPage?: (scope: SavedBrowserScope) => Promise<boolean>;
  releaseAbandoned?: (scope: SavedBrowserScope, website: string) => Promise<boolean>;
  names?: (scope: EnvVariableRuntimeScope, host: string, lookup?: SavedLoginLookup) => Promise<SavedLoginNames | null>;
  open?: typeof openSavedLogin;
  /** True when this site's saved login was rejected a moment ago. Retrying would risk locking the account. */
  recentlyRejected?: (scope: EnvVariableRuntimeScope, host: string, list: EnvVariableScope) => Promise<boolean>;
  /** Records that the site rejected the saved login. */
  recordRejection?: (scope: EnvVariableRuntimeScope, host: string, list: EnvVariableScope) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

export interface AutoSignInOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Fixed public activity labels only, never form contents or credential values. */
  onProgress?: (activity: string) => void;
}

const POLL_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 90_000;
const FILLABLE: readonly PrivateBrowserLoginForm["step"][] = ["email", "password", "email_password", "browser", "fields"];

const pause = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

export async function signInWithSavedLogin(
  scope: SavedBrowserScope,
  variables: EnvVariableRuntimeScope,
  options: AutoSignInOptions = {},
  dependencies: AutoSignInDependencies = {}
): Promise<AutoSignInOutcome> {
  let completed = false;
  let waitForInput = false;
  /* The sequence of forms, reads and submissions this attempt saw, so a
     failed automatic sign-in shows where it stopped. Codes only, never values. */
  const trail: string[] = [];
  const seen: { step?: PrivateBrowserLoginForm["step"] } = {};
  const started = Date.now();
  let outcome: AutoSignInOutcome | undefined;
  try {
    outcome = await attemptSavedLogin(scope, variables, options, dependencies, trail, seen);
    if (!outcome.ok && seen.step !== undefined) outcome = { ...outcome, step: seen.step };
    completed = outcome.ok;
    waitForInput = !outcome.ok && ["needs_code", "rejected", "recently_rejected", "retry_limit"].includes(outcome.reason);
    return outcome;
  } finally {
    browserEvent("auto_sign_in.summary", {
      signed_in: outcome?.ok === true, reason: outcome !== undefined && !outcome.ok ? outcome.reason : undefined,
      website_host: outcome?.host, duration_ms: Date.now() - started, trail: trail.join(" > "), steps: trail.length,
      retry_turn: scope.savedLoginRetryTurnId !== undefined, unattended: variables.memberId === null, hand_off: !completed,
      wait_for_input: waitForInput,
      cause_name: outcome !== undefined && !outcome.ok && outcome.cause instanceof Error ? outcome.cause.name : undefined,
      cause_code: outcome !== undefined && !outcome.ok ? classifyCause(outcome.cause) : undefined
    });
    if (!completed) await browserStep("auto_sign_in.hand_off", () => (dependencies.handOff ?? handoffPrivateBrowserLogin)(scope, { waitForInput }), { wait_for_input: waitForInput });
  }
}

const classifyCause = (cause: unknown) => cause === undefined ? undefined : classifyBrowserLoginFailure(cause);

/** Appends one bounded trail entry. */
function mark(trail: string[], entry: string): void {
  if (trail.length < 60) trail.push(entry);
  else if (trail.length === 60) trail.push("...");
}

async function attemptSavedLogin(
  scope: SavedBrowserScope,
  variables: EnvVariableRuntimeScope,
  options: AutoSignInOptions = {},
  dependencies: AutoSignInDependencies = {},
  trail: string[] = [],
  seen: { step?: PrivateBrowserLoginForm["step"] } = {}
): Promise<AutoSignInOutcome> {
  const prepare = dependencies.prepare ?? preparePrivateBrowserLoginForm;
  const submitSaved = dependencies.submitSaved ?? submitSavedBrowserLoginForm;
  const check = dependencies.check ?? checkPrivateBrowserLogin;
  const openSignInPage = dependencies.openSignInPage ?? openPrivateSignInPage;
  const releaseAbandoned = dependencies.releaseAbandoned ?? releaseAbandonedPrivateLogin;
  const names = dependencies.names ?? savedLoginNames;
  const open = dependencies.open ?? openSavedLogin;
  const recentlyRejected = dependencies.recentlyRejected ?? savedLoginRecentlyRejected;
  const recordRejection = dependencies.recordRejection ?? recordSavedLoginRejection;
  const sleep = dependencies.sleep ?? pause;
  const now = dependencies.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  // Each form step gets the saved login once. A second look at the same step means the site did not move on.
  const submitted = new Map<string, SavedLoginChoice>();
  let lastHost: string | undefined;
  let triedSignInLink = false;
  let readFailures = 0;
  let preSubmitReadFailures = 0;
  // The last password sent in this run, so one the website never confirms still rests.
  let passwordSent: { host: string; choice: SavedLoginChoice } | null = null;
  const opened: string[] = [];
  const fail = (reason: AutoSignInFailure, cause?: unknown): AutoSignInOutcome => ({ ok: false, reason, host: lastHost, ...(cause === undefined ? {} : { cause, secrets: opened }) });

  while (now() < deadline) {
    if (options.signal?.aborted) return { ok: false, reason: "failed", host: lastHost };
    let prepared: Awaited<ReturnType<typeof prepare>>;
    try {
      options.onProgress?.("Checking the sign-in page");
      prepared = await prepare(scope);
      readFailures = 0;
    } catch (cause) {
      mark(trail, `read_failed:${classifyBrowserLoginFailure(cause)}`);
      // Re-read temporary failures on the server, including unattended runs.
      // Never retry a credential submission or an ownership/state refusal.
      if (!options.signal?.aborted && ["form_unavailable", "browser_unavailable", "timeout", "lock_timeout", "statement_timeout", "db_conflict",
        "browser_changed", "operation_running"]
        .includes(classifyBrowserLoginFailure(cause))) {
        const remaining = deadline - now();
        options.onProgress?.("The sign-in page is slow. Retrying automatically");
        if (remaining > 0) await sleep(Math.min(4_000 * 2 ** Math.min(readFailures++, 3), 30_000, remaining));
        continue;
      }
      // The sign-in page is not open, or access to it changed.
      return fail(submitted.size === 0 ? "not_ready" : "failed", cause);
    }
    const { login, form } = prepared;
    seen.step = form.step;
    mark(trail, `form:${form.step}${form.invalid === true ? ":invalid" : ""}:${login.phase}`);
    // A ready state can belong to an earlier login in this same chat. A new
    // model-requested sign-in must use the fresh form, not report that old
    // credential entry as complete. Verifying still protects an in-flight entry.
    if (login.phase === "verifying" || (login.phase === "ready" && submitted.size > 0)) return { ok: true, host: lastHost };
    if (form.step === "code") return { ok: false, reason: "needs_code", host: lastHost };
    // Only runtime-inspected existing credentials with complete public answers can skip the private card.
    if (form.step === "fields" && form.savedLoginEligible !== true) return { ok: false, reason: "no_saved_login", host: lastHost };

    if (FILLABLE.includes(form.step) && form.token !== undefined && form.website !== null) {
      const host = new URL(form.website).hostname;
      lastHost = host;
      const key = `${form.website}:${form.step}`;
      const used = submitted.get(key);
      if (used !== undefined) {
        // The form came back after the saved login went in. The site said no.
        if (form.invalid === true) {
          await recordRejection(variables, host, used.scope).catch(browserSwallowed("auto_sign_in.record_rejection", undefined));
          return { ok: false, reason: "rejected", host: lastHost };
        }
        // The account was named but the page still has no form. Many sites show a landing page with a sign-in link first.
        if (form.step === "browser" && !triedSignInLink) {
          triedSignInLink = true;
          const clicked = await openSignInPage(scope).catch(browserSwallowed("auto_sign_in.open_sign_in_page", false));
          mark(trail, clicked ? "sign_in_link_clicked" : "sign_in_link_missing");
          if (clicked) {
            await sleep(POLL_MS);
            continue;
          }
        }
      } else {
        // Only the step that names the account may use a login saved on a sibling host.
        let saved: Awaited<ReturnType<typeof names>>;
        let inventoryFailures = 0;
        while (true) {
          if (options.signal?.aborted) return fail("failed");
          try {
            saved = await names(variables, host, { siblings: form.step === "browser" });
            if (options.signal?.aborted) return fail("failed");
            if (now() >= deadline) return fail("temporarily_unavailable");
            break;
          } catch (cause) {
            mark(trail, "saved_login_lookup_failed");
            browserSwallowed("auto_sign_in.saved_login_names", null)(cause);
            if (transientReadFailureCode(cause) === undefined) return fail("failed", cause);
            const remaining = deadline - now();
            if (remaining <= 0) return fail("temporarily_unavailable", cause);
            await sleep(Math.min(4_000 * 2 ** Math.min(inventoryFailures++, 3), 30_000, remaining));
            if (now() >= deadline) return fail("temporarily_unavailable", cause);
          }
        }
        // A browser step only needs the account, so a login saved without an email cannot answer it.
        const choices = form.step === "browser" ? saved?.choices.filter((choice) => choice.email !== null) : saved?.choices;
        if (choices === undefined || choices.length === 0) return { ok: false, reason: "no_saved_login", host: lastHost };
        // Two saved logins need a person to choose. Nobody can be asked here.
        if (choices.length > 1) return { ok: false, reason: "choose_login", host: lastHost };
        const choice = choices[0];
        if (!(scope.savedLoginRetryTurnId && variables.memberId !== null && scope.automationPrincipal === undefined)
          && await recentlyRejected(variables, host, choice.scope).catch(browserSwallowed("auto_sign_in.recently_rejected", false))) return { ok: false, reason: "recently_rejected", host: lastHost };
        submitted.set(key, choice);
        mark(trail, `submit:${form.step}:${choice.scope}`);
        options.onProgress?.("Signing in with saved access");
        const token = form.token;
        const fill = () => submitSaved(scope, token, async (target, step) => {
          const login = await open(variables, target, choice.scope, { siblings: step === "browser" });
          if (login !== null) {
            opened.push(login.password, ...(login.email === null ? [] : [login.email]));
            // The opened login never enters the browser trace.
            scrubBrowserTrace(literalScrubber([login.password, ...(login.email === null ? [] : [login.email])]));
          }
          return login;
        });
        try {
          try {
            await fill();
          } catch (cause) {
            // A sign-in another chat left open holds this website. The person asked for this one, so it goes.
            if (!(cause instanceof PrivateLoginBusyError) || !await releaseAbandoned(scope, form.website).catch(browserSwallowed("auto_sign_in.release_abandoned", false))) throw cause;
            mark(trail, "released_abandoned_sign_in");
            await fill();
          }
        } catch (cause) {
          mark(trail, `submit_failed:${classifyBrowserLoginFailure(cause)}`);
          if (cause instanceof Error && "code" in cause && cause.code === "saved_login_retry_used") return fail("retry_limit");
          if (cause instanceof Error && "credentialSubmissionNotStarted" in cause && cause.credentialSubmissionNotStarted === true) {
            // Only the runtime's read-before-opening-credentials boundary can
            // authorize this retry. A failed or uncertain press never does.
            submitted.delete(key);
            await sleep(Math.min(4_000 * 2 ** Math.min(preSubmitReadFailures++, 3), 30_000, Math.max(0, deadline - now())));
            continue;
          }
          // A stale binding was refused before any credential claim. Re-read
          // the replacement form and resolve the saved login again there.
          if (["card_changed", "card_expired", "browser_changed"].includes(classifyBrowserLoginFailure(cause))) {
            submitted.delete(key);
            await sleep(Math.min(POLL_MS, Math.max(0, deadline - now())));
            continue;
          }
          return fail("failed", cause);
        }
        preSubmitReadFailures = 0;
        if (form.step === "password" || form.step === "email_password" || form.step === "fields") passwordSent = { host, choice };
        continue;
      }
    }

    await sleep(POLL_MS);
    try {
      const phase = (await check(scope)).phase;
      if (phase === "verifying" || (phase === "ready" && submitted.size > 0)) return { ok: true, host: lastHost };
    } catch (cause) {
      /* A check that cannot run yet is not a refusal. */
      mark(trail, `check_failed:${classifyBrowserLoginFailure(cause)}`);
    }
  }
  // A website may turn a password away in words the form reader does not know. A
  // password that was sent and never confirmed rests, so each later run does not
  // send it again until the account locks.
  if (passwordSent !== null) await recordRejection(variables, passwordSent.host, passwordSent.choice.scope).catch(browserSwallowed("auto_sign_in.record_rejection", undefined));
  // No credential operation started. An exhausted read budget is still an
  // unavailable service, not evidence that a person must authenticate.
  if ((readFailures > 0 && submitted.size === 0) || preSubmitReadFailures > 0) return { ok: false, reason: "temporarily_unavailable", host: lastHost };
  return { ok: false, reason: "timeout", host: lastHost };
}
