"use client";

import { useEffect, useRef, useState } from "react";
import { GlobeIcon, KeyIcon } from "@/components/ui/icons";
import type { TranscriptMessage as EveMessage } from "@/lib/transcript-message";
import { ActionButton } from "@/components/ui/action-button";
import { FormSelect } from "@/components/ui/form-control";
import { Input } from "@/components/ui/input";
import * as api from "@/lib/console-api";
import { lookingAtCard, useLastActivity } from "@/lib/browser-login-attention";
import { browserLoginContinuationCanRetry, reportBrowserLoginContinuationFailure, type BrowserLoginContinuation } from "@/lib/browser-login-continuation";
import {
  browserLoginErrorKey, browserLoginErrorName, browserLoginFailureCode, browserLoginHttpStatus, browserLoginSubmitFailure, browserLoginSubmissionNotStarted,
  reportBrowserLoginCard, type BrowserLoginCardProperties
} from "@/lib/browser-login-diagnostics";
import { cn } from "@/lib/utils";
import { PuffleMark } from "@/components/puffle-mark";
import { CHAT_CARD_CHECKBOX, CHAT_CARD_FIELD_INPUT, CHAT_CARD_FIELD_LABEL, CHAT_CARD_INSET, CHAT_CARD_SURFACE, ChatCardAlert, ChatCardDescription, ChatCardError, ChatCardFooter, ChatCardHeader } from "./chat-card";
import { ScopeChoice } from "./environment-pane/scope-choice";
import { composerColumn } from "./chat-column";
import { BROWSER_SIGN_IN_REQUIRED_MESSAGE } from "../../../../agent/lib/browser-auth";

/** Whether the person asked to keep this login, and in whose list. Unchecked means this sign-in only. */
interface SaveChoice { on: boolean; scope: api.EnvVariableScope }

const AUTHENTICATION_CHECK_TIMEOUT_MS = 10_000;

const SAVE_FAILURES: Record<string, string> = {
  value_too_short: "A saved email and password each need at least 8 characters.",
  insufficient_permissions: "Only admins can save to the organization."
};

/** Said after a sign-in that went through, so the person knows whether the login was kept. */
function websiteLoginSaveMessage(saved: api.WebsiteLoginSave): string {
  const shared = saved.ok && saved.scope === "organization";
  if (saved.ok && "pending" in saved) return shared ? "Will save for your workspace after sign-in." : "Will save after sign-in.";
  if (saved.ok) return shared ? "Saved for your workspace." : "Saved for next time.";
  return `Signed in. Puffle could not save the login for next time. ${SAVE_FAILURES[saved.error] ?? "Try again from Settings, Environment."}`;
}

/** "d***@gmail.com" from a saved login note such as "Login for acme.com as d***@gmail.com". */
const savedLoginAccount = (note: string) => /\sas\s+(\S+)\s*$/u.exec(note)?.[1] ?? (note || null);

/** Keep a sign-in request through failed Browser retries until success or cancellation. */
export function browserSignInRequest(messages: readonly EveMessage[]): { website: string | null } | null {
  for (const message of [...messages].reverse()) {
    for (const part of [...message.parts].reverse()) {
      if (part.type !== "dynamic-tool" || part.toolName !== "browser") continue;
      if (part.state === "output-error") {
        if (part.errorText === "Sign-in cancelled. This task is stopped.") return null;
        // Eve omits output and browserOrigin for failed tool results. These
        // runtime messages request a card; the authenticated form route still
        // determines the actual website, fields, and owner-bound target.
        if (part.errorText === BROWSER_SIGN_IN_REQUIRED_MESSAGE
          || part.errorText === "Use the private sign-in card in chat. It asks for the fields this website needs."
          || part.errorText === "Use the private sign-in card in chat. It asks for email, password or verification code as the website needs them. Do not ask for login details in chat messages or question tools.") {
          return { website: null };
        }
        continue;
      }
      if (part.state !== "output-available") continue;
      const output = part.output as { code?: unknown; browserOrigin?: unknown; ok?: unknown } | null;
      if (!output || output.ok === true || output.code === "sign_in_cancelled") return null;
      if (!["browser_sign_in_required", "waiting_for_sign_in", "browser_login_removed"].includes(String(output.code))) continue;
      let website: string | null = null;
      if (typeof output.browserOrigin === "string") {
        try {
          const url = new URL(output.browserOrigin);
          if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) website = url.origin;
        } catch { /* The trusted browser page supplies the website. */ }
      }
      return { website };
    }
  }
  return null;
}

const EMPTY_OPTION = "page-empty-option";

/** One field exactly as the website shows it: its own label, type, placeholder and options. */
function PageField({ field, value, captchaImage, checksFormat, readOnly, disabled, onChange }: {
  field: api.PrivateLoginField;
  value: string | boolean;
  captchaImage?: string;
  /** False when the website turns its browser checks off: its email, address or number box then takes any text. */
  checksFormat: boolean;
  readOnly: boolean;
  disabled: boolean;
  onChange: (next: string | boolean) => void;
}) {
  if (field.type === "checkbox") return <label className="flex w-fit cursor-pointer items-center gap-2 text-body text-puffle">
    <input className={CHAT_CARD_CHECKBOX} type="checkbox" required={field.required} checked={value === true} disabled={disabled} onChange={event => onChange(event.target.checked)} />
    {field.label}
  </label>;
  const text = typeof value === "string" ? value : "";
  // The dropdown cannot hold an empty value, so the page's empty choice travels under a stand-in and stays pickable.
  if (field.type === "select") return <label className={CHAT_CARD_FIELD_LABEL}>{field.label}
    <FormSelect className={CHAT_CARD_FIELD_INPUT} aria-label={field.label} disabled={disabled} placeholder={field.placeholder}
      value={text === "" && field.options?.some(option => option.value === "") ? EMPTY_OPTION : text}
      onValueChange={next => onChange(next === EMPTY_OPTION ? "" : next)}
      options={field.options?.map(option => option.value === "" ? { ...option, value: EMPTY_OPTION } : option) ?? []} />
  </label>;
  // The keyboard still matches the page's box. Only the format check the website itself skips is left out.
  const unchecked = !checksFormat && (field.type === "email" || field.type === "url" || field.type === "number");
  return <label className={CHAT_CARD_FIELD_LABEL}>{field.label}
    {field.role === "captcha" && captchaImage && <img alt={field.label} className="h-auto max-h-32 w-fit max-w-full rounded-[8px] border border-border" src={captchaImage} />}
    <Input className={CHAT_CARD_FIELD_INPUT} aria-label={field.label} type={unchecked ? "text" : field.type}
      inputMode={unchecked ? field.type === "number" ? "decimal" : field.type as "email" | "url" : undefined} required={field.required} maxLength={field.maxLength}
      autoComplete={field.type === "password" ? field.autocomplete === "new-password" ? "new-password" : "current-password" : field.role === "code" ? "one-time-code" : "off"}
      minLength={field.minLength} pattern={field.pattern} min={field.min} max={field.max} step={field.step}
      placeholder={field.placeholder} value={text} onChange={event => onChange(event.target.value)} readOnly={readOnly} disabled={disabled} />
  </label>;
}

/** Match the question-card layout, but post values only to the private sign-in route. */
function PrivateLoginFields({ form, initial, account, canSubmit, disabled, save, canManageOrganization, onSaveChange, onSubmit, onCancel }: {
  form: api.PrivateBrowserLoginForm;
  initial: boolean;
  account: string | null;
  canSubmit: boolean;
  disabled: boolean;
  save: SaveChoice;
  canManageOrganization: boolean;
  onSaveChange: (next: SaveChoice) => void;
  onSubmit: (credential: api.PrivateLoginCredential) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [email, setEmail] = useState(initial ? "" : account ?? "");
  const [password, setPassword] = useState("");
  const [passcode, setPasscode] = useState("");
  const pageFields = form.fields;
  // A form the fixed steps cannot hold is answered field by field, in the page's order.
  const described = form.step === "fields" && pageFields !== undefined;
  // A box the page already filled, such as the password before a one-time code, is kept as it is and not asked again.
  // The account and the captcha are always asked: one names the sign-in, the other changes with every page.
  const kept = (field: api.PrivateLoginField) => described && field.filled === true && field.role !== "captcha"
    && field.role !== "account" && !(initial && field.role === "identifier");
  const [answers, setAnswers] = useState<(string | boolean | null)[]>(() => (described ? pageFields : []).map(field =>
    kept(field) ? null : field.type === "checkbox" ? field.checked === true : field.type === "select" ? field.selected ?? ""
      : field.role === "account" && !initial ? account ?? "" : ""));
  const emailNeeded = initial || form.step === "email" || form.step === "email_password";
  const passwordNeeded = form.step === "password" || form.step === "email_password";
  const codeNeeded = form.step === "code";
  // Only the account is the card's own question: the page does not name it on this step, and the sign-in needs it.
  // A page with no form the card can read is signed in through the Browser, so its account may be any name, not only an email.
  const accountNeeded = initial && (form.step === "browser"
    || (pageFields !== undefined && !pageFields.some(field => field.role === "email" || field.role === "account" || field.role === "identifier")));
  const fixedValue = (field: api.PrivateLoginField) => field.role === "email" ? email : field.role === "password" ? password : passcode;
  const setFixedValue = (field: api.PrivateLoginField, next: string) => (field.role === "email" ? setEmail : field.role === "password" ? setPassword : setPasscode)(next);
  const emailOnly = (form.accountType ?? (form.step === "browser" ? "text" : "email")) === "email";
  const accountLabel = emailOnly ? "Email" : "Email or username";
  // A closed rejection stays closed until the next submit, whose rejection shows again.
  const [invalidDismissed, setInvalidDismissed] = useState(false);
  return <form className="grid gap-3" onSubmit={event => {
    event.preventDefault();
    if (disabled || !canSubmit) return;
    // A page's own dropdown is not a native control, so its required choice is checked here.
    if (described && pageFields.some((field, index) => field.type === "select" && field.required && !field.emptyAllowed && !answers[index])) return;
    setInvalidDismissed(false);
    // A kept box left empty keeps what the page holds.
    const credential: api.PrivateLoginCredential = described
      ? { fields: answers.map((answer, index) => kept(pageFields[index]!) && answer === "" ? null : answer), ...(accountNeeded ? { email } : {}) }
      : { ...(emailNeeded ? { email } : {}), ...(passwordNeeded ? { password } : {}), ...(codeNeeded ? { passcode } : {}) };
    void onSubmit(credential).then(consumed => {
      if (!consumed) return;
      setPassword(""); setPasscode("");
      setAnswers(current => current.map((answer, index) => answer !== null && (pageFields?.[index]?.type === "password" || pageFields?.[index]?.role === "captcha") ? "" : answer));
    });
  }}>
    {form.invalid && !invalidDismissed && <ChatCardAlert onDismiss={() => setInvalidDismissed(true)}>{codeNeeded ? "The website did not accept that code. Enter a new code and try again."
      : described ? "The website did not accept these details. Check them and try again." : emailOnly ? "The website did not accept your email or password. Check your details and try again."
      : "The website did not accept your login details. Check your details and try again."}</ChatCardAlert>}
    {/* After a rejection the kept boxes are shown too, so a wrong answer can be corrected. */}
    {described && form.invalid && pageFields.some(kept) && <ChatCardDescription>Boxes you leave empty keep what you entered before.</ChatCardDescription>}
    {accountNeeded && <label className={CHAT_CARD_FIELD_LABEL}>Account you&apos;re signing in to
      <Input className={CHAT_CARD_FIELD_INPUT} name="credential" aria-label="Account you're signing in to" autoComplete="off" required maxLength={200} value={email} onChange={event => setEmail(event.target.value)} disabled={disabled} />
    </label>}
    {/* A fixed step's email, password or code is always needed, whatever the page marks. */}
    {pageFields?.map((field, index) => !(kept(field) && !form.invalid) && <PageField key={index}
      field={described ? kept(field) ? { ...field, required: false } : field : { ...field, required: true }} captchaImage={form.captchaImage} checksFormat={!form.noValidate} disabled={disabled}
      value={described ? answers[index] ?? "" : fixedValue(field)}
      readOnly={(field.role === "email" || field.role === "account") && !initial && account !== null}
      onChange={next => described ? setAnswers(current => current.map((answer, at) => at === index ? next : answer)) : setFixedValue(field, String(next))} />)}
    {pageFields === undefined && emailNeeded && !accountNeeded && <label className={CHAT_CARD_FIELD_LABEL}>{accountLabel}
      <Input className={CHAT_CARD_FIELD_INPUT} name="credential" aria-label={accountLabel} type={emailOnly ? "email" : "text"} autoComplete="off" required maxLength={200}
        placeholder={emailOnly ? "you@example.com" : "Email or username"} value={email} onChange={event => setEmail(event.target.value)} readOnly={!initial && account !== null} disabled={disabled} />
    </label>}
    {pageFields === undefined && passwordNeeded && <label className={CHAT_CARD_FIELD_LABEL}>Password
      <Input className={CHAT_CARD_FIELD_INPUT} name="password" aria-label="Password" type="password" autoComplete="current-password" required maxLength={4096} value={password} onChange={event => setPassword(event.target.value)} disabled={disabled} />
    </label>}
    {pageFields === undefined && codeNeeded && <label className={CHAT_CARD_FIELD_LABEL}>Verification code
      <Input className={CHAT_CARD_FIELD_INPUT} name="passcode" aria-label="Verification code" type="password" autoComplete="one-time-code" required maxLength={128} value={passcode} onChange={event => setPasscode(event.target.value)} disabled={disabled} />
    </label>}
    {/* The browser step only verifies an account, and a form of the page's own fields holds more than an email and password, so neither is kept. */}
    {!described && (passwordNeeded || (emailNeeded && form.step !== "browser")) && <div className="grid gap-2">
      <label className="flex w-fit cursor-pointer items-center gap-2 text-body text-puffle">
        <input className={CHAT_CARD_CHECKBOX} type="checkbox" checked={save.on} disabled={disabled} onChange={event => onSaveChange({ ...save, on: event.target.checked })} />
        Save for next time
      </label>
      {save.on && <ScopeChoice canManageOrganization={canManageOrganization} disabled={disabled} onChange={scope => onSaveChange({ ...save, scope })} value={save.scope} />}
    </div>}
    <ChatCardFooter>
      <ActionButton size="sm" variant="outline" aria-label={initial ? "Cancel" : "Cancel sign-in and stop task"} onClick={onCancel}>Cancel</ActionButton>
      <ActionButton size="sm" type="submit" variant="primary" disabled={disabled || !canSubmit}>{form.submitLabel ?? (codeNeeded ? "Verify" : passwordNeeded ? "Sign in" : form.step === "browser" ? "Continue privately" : "Continue")}</ActionButton>
    </ChatCardFooter>
  </form>;
}

export function BrowserLoginCard({ sessionId, enabled, visible, browserBusy = false, refreshKey = 0, request = null, onBrowserChange, onComplete }: {
  sessionId: string;
  enabled: boolean;
  visible: boolean;
  browserBusy?: boolean;
  refreshKey?: number;
  request?: { website: string | null } | null;
  onBrowserChange: (show: boolean) => void;
  onComplete: (continuation: BrowserLoginContinuation) => Promise<void | "waiting">;
}) {
  const lastActivityAt = useLastActivity();
  const [login, setLogin] = useState<api.SavedBrowserLoginView | null>(null);
  const [supported, setSupported] = useState<boolean | null>(null);
  const [website, setWebsite] = useState(request?.website ?? "");
  const [form, setForm] = useState<api.PrivateBrowserLoginForm | null>(null);
  const [editing, setEditing] = useState(false);
  const [restartWebsite, setRestartWebsite] = useState<string | null>(null);
  const [pending, setPending] = useState<"submit" | "saved" | "cancel" | "retry" | "finish" | "restart" | null>(null);
  // The cancelled sign-in the person closed. A later one shows its own card again.
  const [dismissedRevision, setDismissedRevision] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [continuationWaiting, setContinuationWaiting] = useState(false);
  const [verificationDelayed, setVerificationDelayed] = useState(false);
  const verificationDelayedRef = useRef(false);
  const [save, setSave] = useState<SaveChoice>({ on: false, scope: "personal" });
  const [canManageOrganization, setCanManageOrganization] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  // With two saved logins, the one the person chose stays chosen for the next step of the same sign-in.
  const [chosenLogin, setChosenLogin] = useState<api.EnvVariableScope | null>(null);
  const callbacks = useRef({ onComplete, onBrowserChange });
  callbacks.current = { onComplete, onBrowserChange };
  const lastWebsiteRequest = useRef(request?.website);
  const actionId = useRef(0);
  const pendingAction = useRef<typeof pending>(null);
  const observedHandoff = useRef(false);
  const privateRevision = useRef<number | null>(null);
  const continuationRevision = useRef<number | null>(null);
  const continuationAbort = useRef<AbortController | null>(null);
  const cancellationRequested = useRef(false);
  // The person asked to sign in again, which needs the form even without a fresh request from the chat.
  const restarted = useRef(false);
  const notified = useRef(false);
  // Each website step is tried with its saved login once; a failure falls back to typing.
  const savedLoginTried = useRef(new Set<string>());
  // Counts only. They travel with the diagnostics events below and never leave as text.
  const pollStats = useRef({ mountedAt: Date.now(), polls: 0, failures: 0, consecutive: 0, slowest: 0 });
  const handoffSession = useRef(sessionId);
  if (handoffSession.current !== sessionId) {
    handoffSession.current = sessionId;
    observedHandoff.current = false;
    privateRevision.current = null;
    continuationRevision.current = null;
    cancellationRequested.current = false;
    notified.current = false;
  }
  const context = useRef({ sessionId, enabled });
  context.current = { sessionId, enabled };
  const current = (id: number) => actionId.current === id && context.current.sessionId === sessionId && context.current.enabled;

  useEffect(() => {
    if (lastWebsiteRequest.current !== request?.website) {
      observedHandoff.current = false; privateRevision.current = null; notified.current = false;
      continuationRevision.current = null;
      cancellationRequested.current = false;
      setContinuationWaiting(false);
      setForm(null); setEditing(false); setRestartWebsite(null); setError(null); setReconnecting(false);
      // Keeping a login is chosen for one website at a time.
      setSave({ on: false, scope: "personal" }); setSavedNotice(null); setChosenLogin(null);
    }
    lastWebsiteRequest.current = request?.website;
    if (request?.website) setWebsite(request.website);
  }, [request?.website]);
  useEffect(() => {
    // A finished or cancelled sign-in ends the choice, so the next one asks again.
    if (login?.phase === "ready" || login?.phase === "cancelled" || login?.phase === "available") setChosenLogin(null);
    // A restarted sign-in needs its form only until it finishes or is cancelled again.
    if (login?.phase === "ready" || login?.phase === "cancelled") restarted.current = false;
  }, [login?.phase]);
  useEffect(() => {
    // Pane visibility, busy state and refreshes do not own an accepted send.
    // Only the sign-in context or explicit cancellation can abort its receipt.
    const abort = new AbortController();
    continuationAbort.current = abort;
    return () => {
      abort.abort();
      if (continuationAbort.current === abort) continuationAbort.current = null;
    };
  }, [attempt, enabled, request?.website, sessionId]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let continuationInProgress = false;
    let dispatching = false;
    let continuationWaits = 0;
    const abort = new AbortController();
    const continuationSignal = continuationAbort.current!.signal;
    pollStats.current.consecutive = 0;
    let failedCall: "computer" | "check" | "prepare" | "logins" = "computer";
    const timed = async <T,>(call: typeof failedCall, work: Promise<T>): Promise<T> => {
      const started = performance.now();
      try { return await work; }
      catch (cause) { failedCall = call; throw cause; }
      finally {
        const duration = Math.round(performance.now() - started);
        pollStats.current.slowest = Math.max(pollStats.current.slowest, duration);
        if (duration >= 3_000 && live) reportBrowserLoginCard("poll_slow", { sessionId, call, duration_ms: duration });
      }
    };
    const presentForm = (prepared: api.PrivateBrowserLoginFormReply) => {
      const waiting = prepared.form.step === "waiting";
      setForm(previous => waiting && previous && previous.step !== "waiting" && previous.website === prepared.form.website
        ? { ...previous, token: undefined } : prepared.form);
      setLogin(prepared.login);
      setCanManageOrganization(prepared.canManageOrganization === true);
      setError(null);
      setEditing(true);
      setRestartWebsite(null);
      if (prepared.form.website) setWebsite(prepared.form.website);
    };
    let initialFormPrepared = false;
    let inFlight = false;
    let waitingForAuthentication = false;
    let authInFlight = false;
    let authAttempts = 0;
    const read = async () => {
      if (inFlight) return;
      inFlight = true;
      try { await readOnce(); } finally { inFlight = false; }
    };
    const recoverAuthentication = async (id: number) => {
      const active = () => live && current(id) && !abort.signal.aborted && pendingAction.current === null
        && !notified.current && !cancellationRequested.current;
      if (authInFlight || !active()) return;
      authInFlight = true;
      const check = new AbortController();
      let rejectCheck!: (cause: unknown) => void;
      const interrupted = new Promise<never>((_resolve, reject) => { rejectCheck = reject; });
      const interrupt = () => {
        check.abort();
        rejectCheck(new DOMException("Authentication check interrupted", "AbortError"));
      };
      abort.signal.addEventListener("abort", interrupt, { once: true });
      const deadline = setTimeout(interrupt, AUTHENTICATION_CHECK_TIMEOUT_MS);
      try {
        // Bound token acquisition as well as fetch; either can stall.
        const session = await Promise.race([api.getSession(check.signal), interrupted]);
        clearTimeout(deadline);
        if (!active()) return;
        if (session.authenticated) {
          waitingForAuthentication = false;
          await read();
          return;
        }
      } catch {}
      finally {
        clearTimeout(deadline);
        abort.signal.removeEventListener("abort", interrupt);
        authInFlight = false;
      }
      if (active()) timer = setTimeout(() => void recoverAuthentication(id), Math.min(30_000, 4_000 * 2 ** Math.min(++authAttempts, 3)));
    };
    const readOnce = async () => {
      const id = actionId.current;
      const readStarted = performance.now();
      pollStats.current.polls += 1;
      let requiresSignIn = request !== null;
      let formWaiting = false;
      try {
        const looking = lookingAtCard(Date.now(), lastActivityAt.current, document.visibilityState === "visible");
        const reading = await timed("computer", api.getComputer(sessionId, abort.signal, looking, "browser"));
        if (!live || !current(id) || pendingAction.current !== null) return;
        if (!reading.computer?.browser) setReconnecting(true);
        let next = reading.login ?? null;
        let earlyForm: api.PrivateBrowserLoginFormReply | undefined;
        let earlyFormFailure: { cause: unknown } | undefined;
        const unattendedWithoutBrowser = !reading.computer?.browser
          && !lookingAtCard(Date.now(), lastActivityAt.current, document.visibilityState === "visible");
        requiresSignIn ||= next?.phase === "account_required";
        if (next?.phase === "account_required" && (notified.current || continuationRevision.current !== null)) {
          observedHandoff.current = false; privateRevision.current = null; notified.current = false;
          continuationRevision.current = null;
          setContinuationWaiting(false);
        }
        if (next?.phase === "private" && !next.cancellationPending) {
          if (next.revision !== privateRevision.current && (notified.current || continuationRevision.current !== null)) {
            notified.current = false; continuationRevision.current = null;
            cancellationRequested.current = false;
          }
          observedHandoff.current = true;
          privateRevision.current = next.revision ?? null;
          setLogin(next);
        }
        // Make the owner's fields usable before waiting for account checks.
        // A failed form read must still allow a check to confirm completed entry.
        if (request !== null && next?.phase === "private" && !next.cancellationPending && !initialFormPrepared && !unattendedWithoutBrowser) {
          try {
            earlyForm = await timed("prepare", api.preparePrivateBrowserLoginForm(sessionId));
            if (!live || !current(id) || pendingAction.current !== null) return;
            presentForm(earlyForm);
            next = earlyForm.login;
            initialFormPrepared = earlyForm.form.step !== "waiting";
          } catch (cause) { earlyFormFailure = { cause }; }
        }
        if (!live || !current(id) || pendingAction.current !== null) return;
        if ((next?.phase === "private" || (next?.phase === "verifying" && verificationDelayedRef.current && !next.modelManaged && !browserBusy)) && !next.cancellationPending) {
          const checked = await timed("check", api.privateBrowserLogin(sessionId, "check"));
          if (!live || !current(id) || pendingAction.current !== null) return;
          if (checked.saved !== undefined) setSavedNotice(websiteLoginSaveMessage(checked.saved));
          next = checked.login;
        }
        if (next?.phase === "checking") observedHandoff.current = true;
        // A runtime-managed saved login already continues in its model turn.
        // Only a durable human-entry handoff may enqueue another chat turn.
        const finishedWithoutHandoff = (next?.phase === "verifying" || next?.phase === "ready") && next.modelManaged === true
          && (request?.website == null || request.website === next.website);
        if (finishedWithoutHandoff) {
          observedHandoff.current = false; notified.current = true; continuationRevision.current = null;
          setContinuationWaiting(false); setForm(null); setEditing(false); setError(null);
        }
        // A reload may miss the private phase entirely. Only a durable
        // verified handoff for an active sign-in request can recover it.
        if ((next?.phase === "verifying" || next?.phase === "ready") && !next.modelManaged && !observedHandoff.current && request !== null && next.website && next.account
          && typeof next.resumeRevision === "number" && Number.isSafeInteger(next.resumeRevision) && next.resumeRevision > 0 && !next.cancellationPending && !next.reuseUnsupported) {
          try {
            const verifiedWebsite = new URL(next.website);
            if (request.website === null || new URL(request.website).origin === verifiedWebsite.origin) {
              observedHandoff.current = true;
              privateRevision.current = next.resumeRevision;
            }
          } catch { /* An unrelated saved login cannot authorize continuation. */ }
        }
        const failedSave = next?.phase === "not_saved" && next.website !== null && next.account !== null;
        const retryStartup = failedSave && reading.computer?.browser === null;
        if (failedSave && !retryStartup && (request !== null || observedHandoff.current)) {
          observedHandoff.current = true;
          privateRevision.current = next?.revision ?? null;
          setForm(null); setEditing(false);
        }
        setLogin(next);
        setSupported(reading.login !== undefined);
        const target = next?.website ?? request?.website;
        if (target) setWebsite(target);
        const needsForm = !finishedWithoutHandoff && (!failedSave || retryStartup) && (request !== null || restarted.current || next?.phase === "account_required" || retryStartup)
          && (!observedHandoff.current || !["verifying", "ready"].includes(next?.phase ?? "")) && next?.phase !== "cancelled";
        if (!unattendedWithoutBrowser && !next?.cancellationPending && (next?.phase === "private" || (needsForm && !browserBusy && !restartWebsite))) {
          let prepared: Awaited<ReturnType<typeof api.preparePrivateBrowserLoginForm>>;
          try {
            if (earlyFormFailure !== undefined) throw earlyFormFailure.cause;
            prepared = earlyForm !== undefined && earlyForm.login.revision === next?.revision && earlyForm.login.phase === next?.phase
              ? earlyForm : await timed("prepare", api.preparePrivateBrowserLoginForm(sessionId));
          } catch (cause) {
            if (!live || !current(id) || pendingAction.current !== null) return;
            if (browserLoginFailureCode(cause) !== "open_page_first" || (next?.phase !== "account_required" && !retryStartup) || !next?.website) throw cause;
            const required = new URL(next.website);
            if (required.protocol !== "https:" || required.username || required.password) throw cause;
            // The server's required account can outlive its browser. The owner
            // explicitly starts a fresh private sign-in from this account form.
            setRestartWebsite(required.origin); setForm({ step: "email", website: required.origin });
            setEditing(true); setError(null);
            return;
          }
          if (!live || !current(id) || pendingAction.current !== null) return;
          formWaiting = prepared.form.step === "waiting";
          presentForm(prepared);
          next = prepared.login;
        }
        setReconnecting(formWaiting);
        if ((next?.phase === "verifying" || next?.phase === "ready") && !next.modelManaged && observedHandoff.current && !notified.current && !cancellationRequested.current) {
          setForm(null); setEditing(false); setError(null);
          notified.current = true;
          // Keep the handoff visible until the queued turn is acknowledged.
          setContinuationWaiting(true);
          continuationInProgress = true;
          continuationRevision.current ??= next.resumeRevision ?? next.revision ?? privateRevision.current;
          const verifiedRevision = continuationRevision.current;
          const key = `puffle:browser-sign-in-resumed:${sessionId}`;
          let stage: "lock" | "dispatch" = "lock";
          let waiting = false;
          const resume = async () => {
            if (!live || !current(id)) return;
            // Only a revision marker is stored. No account or browser data.
            // This is an optimization; the durable receipt owns deduplication.
            let resumedRevision: string | null = null;
            try { resumedRevision = window.localStorage.getItem(key); }
            catch (cause) { reportBrowserLoginContinuationFailure("storage_read", cause); }
            if (resumedRevision !== null && (verifiedRevision === null || Number(resumedRevision) >= verifiedRevision)) {
              continuationInProgress = false;
              return;
            }
            stage = "dispatch";
            dispatching = true;
            let result: void | "waiting";
            try { result = await callbacks.current.onComplete({ revision: verifiedRevision, signal: continuationSignal }); }
            finally { dispatching = false; }
            if (continuationSignal.aborted || !current(id)) return;
            if (result === "waiting") { waiting = true; return; }
            continuationInProgress = false;
            // Acceptance is already known. Storage failure cannot undo it or
            // turn the next poll into another send.
            if (verifiedRevision !== null) {
              try { window.localStorage.setItem(key, String(verifiedRevision)); }
              catch (cause) { reportBrowserLoginContinuationFailure("storage_write", cause); }
            }
            setContinuationWaiting(false);
            if (live && current(id) && next?.phase === "ready") callbacks.current.onBrowserChange(false);
          };
          try {
            if (window.navigator.locks) await window.navigator.locks.request(key, { signal: abort.signal }, resume);
            else await resume();
            if (waiting && !continuationSignal.aborted && current(id)) {
              continuationInProgress = false;
              notified.current = false;
              setContinuationWaiting(true);
              if (live) timer = setTimeout(() => void read(), Math.min(500 * 2 ** Math.min(continuationWaits++, 6), 30_000));
              else setAttempt(value => value + 1);
              return;
            }
            if (live && current(id)) setContinuationWaiting(false);
          } catch (cause) {
            continuationInProgress = false;
            if (continuationSignal.aborted || !current(id)) return;
            notified.current = false;
            if (stage === "lock" && !live) return;
            setContinuationWaiting(false);
            reportBrowserLoginContinuationFailure(stage, cause);
            const confirmed = next.phase === "ready";
            setError(cause instanceof Error && "code" in cause && cause.code === "browser_resume_outcome_unknown"
              ? `${confirmed ? "Signed in. " : ""}The chat may already have resumed. Check the chat before retrying.`
              : !confirmed ? "Could not continue the account check. Try again."
              : stage === "lock" ? "Signed in. Could not coordinate the task continuation. Try again." : "Signed in. Could not send the task continuation. Try again.");
            return;
          }
        }
        pollStats.current.consecutive = 0;
        if (next?.phase === "private" || next?.phase === "verifying" || next?.phase === "checking" || next?.cancellationPending
          || needsForm) {
          // Four seconds from the start of this read, so a slow read does not stretch the interval.
          timer = setTimeout(() => void read(), Math.max(500, 4_000 - (performance.now() - readStarted)));
        }
      } catch (cause) {
        if (live && !abort.signal.aborted) {
          pollStats.current.failures += 1; pollStats.current.consecutive += 1;
          reportBrowserLoginCard("poll_failed", { sessionId, call: failedCall, status: browserLoginHttpStatus(cause),
            failure_code: browserLoginFailureCode(cause), error_name: browserLoginErrorName(cause),
            consecutive_failures: pollStats.current.consecutive, polls: pollStats.current.polls, failures: pollStats.current.failures });
        }
        if (live && current(id) && !restartWebsite && !abort.signal.aborted && pendingAction.current === null
          && !notified.current && !cancellationRequested.current && (observedHandoff.current || requiresSignIn)) {
          const code = browserLoginFailureCode(cause);
          const status = browserLoginHttpStatus(cause);
          const temporaryCode = code === undefined || code === "unknown" || ["unavailable", "admission_failed", "operation_running",
            "submission_in_progress", "lock_timeout", "statement_timeout", "db_conflict", "db_error", "timeout",
            "state_changed", "card_changed", "card_expired", "fields_changed", "form_changed", "browser_changed", "browser_unavailable", "form_unavailable"].includes(code);
          const temporary = temporaryCode && (status === undefined || status >= 500 || [408, 425, 429].includes(status)
            || (status === 409 && code !== undefined && code !== "unknown"));
          setReconnecting(temporary);
          setError(temporary ? null : code === "open_page_first" ? "Open the website in Browser to continue."
            : status === 401 ? "Sign in to Puffle to continue."
            : status === 403 || status === 404 || ["read_only", "ownership_unverified", "access_withdrawn", "owner_required"].includes(code ?? "")
              ? "You don't have access to this browser." : "Open Browser to finish signing in.");
          if (temporary) {
            timer = setTimeout(() => void read(), Math.min(30_000, 4_000 * 2 ** Math.min(pollStats.current.consecutive - 1, 3)));
          } else if (status === 401) {
            waitingForAuthentication = true;
            timer = setTimeout(() => void recoverAuthentication(id), 4_000);
          }
        }
      }
    };
    void read();
    const onForeground = () => {
      if (document.visibilityState !== "visible" || !live || inFlight) return;
      clearTimeout(timer);
      if (waitingForAuthentication) void recoverAuthentication(actionId.current);
      else void read();
    };
    document.addEventListener("visibilitychange", onForeground);
    return () => {
      document.removeEventListener("visibilitychange", onForeground);
      live = false; abort.abort(); clearTimeout(timer);
      if (continuationInProgress && !dispatching) notified.current = false;
    };
  }, [attempt, browserBusy, enabled, refreshKey, request?.website, restartWebsite, sessionId, visible]);
  useEffect(() => {
    if (!enabled) { actionId.current++; pendingAction.current = null; setPending(null); }
    return () => { actionId.current++; };
  }, [enabled]);
  useEffect(() => {
    setForm(null); setEditing(false); setRestartWebsite(null); setContinuationWaiting(false); setReconnecting(false);
    return () => { actionId.current++; pendingAction.current = null; };
  }, [sessionId]);

  const diagnosticPhase = login?.phase ?? "none";
  const diagnosticStep = form?.step ?? "none";
  const formInvalid = form?.invalid === true;
  const errorVisible = error !== null;
  const diagnosticRevision = login?.revision;
  useEffect(() => {
    verificationDelayedRef.current = false;
    setVerificationDelayed(false);
    if (diagnosticPhase !== "verifying") return;
    const timer = setTimeout(() => {
      verificationDelayedRef.current = true;
      setVerificationDelayed(true);
    }, 60_000);
    return () => clearTimeout(timer);
  }, [sessionId, diagnosticPhase, diagnosticRevision]);
  const stateProperties = (): BrowserLoginCardProperties => ({ sessionId, phase: diagnosticPhase, form_step: diagnosticStep,
    invalid: formInvalid, editing, pending: pending !== null, error_visible: errorVisible, continuation_waiting: continuationWaiting,
    revision: diagnosticRevision, website_known: (login?.website ?? website) !== "" });
  // Reports each state the card shows, and how long a sign-in step has been waiting in it.
  useEffect(() => {
    if (!enabled || (diagnosticPhase === "none" && !editing)) return;
    const properties = stateProperties();
    reportBrowserLoginCard("state_changed", { ...properties, since_mount_ms: Date.now() - pollStats.current.mountedAt });
    if (!(diagnosticPhase === "private" || diagnosticPhase === "verifying" || diagnosticPhase === "checking" || continuationWaiting)) return;
    const timers = [15, 30, 60, 120, 300, 600, 1_800].map(seconds => setTimeout(() => {
      const stats = pollStats.current;
      reportBrowserLoginCard("stuck_waiting", { ...properties, waiting_ms: seconds * 1_000, polls: stats.polls, failures: stats.failures,
        consecutive_failures: stats.consecutive, slowest_ms: stats.slowest });
    }, seconds * 1_000));
    return () => timers.forEach(clearTimeout);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- stateProperties only reads the values listed here
  }, [enabled, sessionId, diagnosticPhase, diagnosticStep, formInvalid, editing, pending, errorVisible, continuationWaiting, diagnosticRevision]);
  useEffect(() => {
    if (enabled && error !== null) reportBrowserLoginCard("error_shown", { ...stateProperties(), message_key: browserLoginErrorKey(error) });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one report per shown error
  }, [enabled, error]);
  const openBrowser = () => {
    reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "open_browser" });
    onBrowserChange(true);
  };

  const cancel = async () => {
    if (!enabled || pendingAction.current === "cancel") return;
    reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "cancel" });
    const id = ++actionId.current;
    cancellationRequested.current = true;
    setReconnecting(false);
    continuationAbort.current?.abort();
    setContinuationWaiting(false);
    observedHandoff.current = true;
    pendingAction.current = "cancel"; setPending("cancel"); setError(null);
    try {
      const next = await api.privateBrowserLogin(sessionId, "cancel");
      if (!current(id)) return;
      setLogin(next.login);
      setEditing(false); setForm(null); setRestartWebsite(null);
      onBrowserChange(next.login.phase === "private" || next.login.phase === "checking");
    } catch {
      if (current(id)) setError("Sign-in could not finish. Check the browser and try again.");
    } finally {
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };

  /* Cancel stops the task and closes this chat's browser. "Sign in again"
     opens the same website's sign-in fresh, and finishing it continues the task. */
  const restart = async () => {
    if (!enabled || pendingAction.current !== null) return;
    reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "restart" });
    const id = ++actionId.current;
    pendingAction.current = "restart"; setPending("restart"); setError(null);
    try {
      const next = await api.privateBrowserLogin(sessionId, "restart");
      if (!current(id)) return;
      cancellationRequested.current = false; notified.current = false; continuationRevision.current = null;
      observedHandoff.current = false; privateRevision.current = null;
      restarted.current = true;
      setLogin(next.login);
    } catch (cause) {
      if (current(id)) setError(browserLoginFailureCode(cause) === "cancel_finishing"
        ? "Puffle is still stopping the task. Try again in a moment." : "Sign-in could not start again. Try again.");
    } finally {
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };
  const finishEntry = async () => {
    if (!enabled || pendingAction.current !== null || browserBusy) return;
    const id = ++actionId.current;
    pendingAction.current = "finish"; setPending("finish"); setError(null);
    try {
      const next = await api.privateBrowserLogin(sessionId, "done");
      if (current(id)) setLogin(next.login);
    } catch {
      if (current(id)) setError("Could not finish private entry. Try again.");
    } finally {
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };
  const retrySave = async () => {
    if (!enabled || pendingAction.current !== null || browserBusy) return;
    reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "retry_save" });
    const id = ++actionId.current;
    pendingAction.current = "retry"; setPending("retry"); setError(null);
    observedHandoff.current = true; notified.current = false;
    continuationRevision.current = null;
    try {
      const next = await api.privateBrowserLogin(sessionId, "check");
      if (current(id)) setLogin(next.login);
    } catch {
      if (current(id)) setError("Check the signed-in browser, then retry saving.");
    } finally {
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };
  const submit = async (credential: api.PrivateLoginCredential) => {
    if (!enabled || !form || (!form.token && !restartWebsite) || pendingAction.current !== null || browserBusy || reconnecting) return false;
    const id = ++actionId.current;
    cancellationRequested.current = false;
    continuationRevision.current = null;
    pendingAction.current = "submit"; setPending("submit"); setError(null);
    observedHandoff.current = true; notified.current = false;
    const submitStarted = performance.now();
    const submitCall = restartWebsite ? "start" : "submit";
    const submitStep = form.step;
    try {
      if (restartWebsite) {
        const next = await api.privateBrowserLogin(sessionId, "start", { website: restartWebsite, account: credential.email ?? "" });
        if (!current(id)) return true;
        privateRevision.current = next.login.revision ?? null;
        setLogin(next.login); setRestartWebsite(null); setForm({ step: "waiting", website: next.login.website });
        reportBrowserLoginCard("submit_result", { sessionId, call: submitCall, outcome: "ok", form_step: submitStep,
          phase: next.login.phase, duration_ms: performance.now() - submitStarted });
        onBrowserChange(true);
        return true;
      }
      const keep = save.on && form.step !== "browser" && form.step !== "fields" && (credential.email !== undefined || credential.password !== undefined);
      const next = await api.submitPrivateBrowserLoginForm(sessionId, form.token!, credential, keep ? { scope: save.scope } : undefined);
      if (!current(id)) return true;
      privateRevision.current = next.login.revision ?? null;
      if (next.saved !== undefined) setSavedNotice(websiteLoginSaveMessage(next.saved));
      setLogin(next.login); setForm(next.form);
      reportBrowserLoginCard("submit_result", { sessionId, call: submitCall, outcome: "ok", form_step: next.form.step,
        phase: next.login.phase, invalid: next.form.invalid === true, duration_ms: performance.now() - submitStarted });
      onBrowserChange(next.form.step === "browser");
      return true;
    } catch (cause) {
      const code = browserLoginFailureCode(cause);
      reportBrowserLoginCard("submit_result", { sessionId, call: submitCall, outcome: "failed", form_step: submitStep,
        status: browserLoginHttpStatus(cause), failure_code: code, error_name: browserLoginErrorName(cause),
        duration_ms: performance.now() - submitStarted });
      // These refusals happen before a credential operation is claimed. Keep
      // the typed values and refresh the form before another deliberate submit.
      const unstarted = browserLoginSubmissionNotStarted(cause) || ["card_changed", "card_expired", "browser_changed"].includes(code ?? "");
      if (current(id)) {
        if (submitCall === "start") setRestartWebsite(null);
        if (unstarted) { setReconnecting(true); setError(null); }
        else { setForm(null); setEditing(false); setError(browserLoginSubmitFailure(code).message); }
      }
      return !unstarted;
    } finally {
      credential.fields?.fill(""); delete credential.email; delete credential.password; delete credential.passcode; delete credential.fields;
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };
  /** Signs in with this website's saved login, filled on the server. Values never reach this page. */
  const submitSaved = async (savedForm: api.PrivateBrowserLoginForm, list?: api.EnvVariableScope) => {
    if (!enabled || !savedForm.token || pendingAction.current !== null || browserBusy || reconnecting) return;
    // A step is answered with its saved login once, whether the person picked it or the card did.
    savedLoginTried.current.add(`${savedForm.website ?? ""}:${savedForm.step}`);
    const id = ++actionId.current;
    cancellationRequested.current = false;
    continuationRevision.current = null;
    pendingAction.current = "saved"; setPending("saved"); setError(null);
    observedHandoff.current = true; notified.current = false;
    try {
      const next = await api.submitSavedPrivateBrowserLoginForm(sessionId, savedForm.token, list);
      if (!current(id)) return;
      if (list !== undefined) setChosenLogin(list);
      privateRevision.current = next.login.revision ?? null;
      setLogin(next.login); setForm(next.form);
      onBrowserChange(next.form.step === "browser");
    } catch (cause) {
      if (current(id)) {
        const unstarted = browserLoginSubmissionNotStarted(cause) || ["card_changed", "card_expired", "browser_changed"].includes(browserLoginFailureCode(cause) ?? "");
        if (unstarted) {
          savedLoginTried.current.delete(`${savedForm.website ?? ""}:${savedForm.step}`);
          setReconnecting(true); setError(null);
        } else setError("Your saved login could not be used. Enter it below.");
      }
    } finally {
      if (current(id)) { pendingAction.current = null; setPending(null); setAttempt(value => value + 1); }
    }
  };
  useEffect(() => {
    // One visible saved login is used at once, with its own list named so the
    // server never has to guess between lists. With two, the person picks below,
    // and the pick carries to the next step.
    const choices = form?.savedLogin?.choices ?? [];
    const pick = choices.length === 1 ? choices[0] : choices.find(choice => choice.scope === chosenLogin);
    if (!enabled || browserBusy || reconnecting || !form?.token || form.invalid || pick === undefined || pendingAction.current !== null) return;
    const key = `${form.website ?? ""}:${form.step}`;
    if (savedLoginTried.current.has(key)) return;
    savedLoginTried.current.add(key);
    void submitSaved(form, pick.scope);
    // Only a new form or step is worth trying again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, enabled, browserBusy, reconnecting, chosenLogin]);
  const active = login?.phase === "private" || login?.phase === "verifying" || login?.phase === "checking";
  // Persisted cancellation still offers an owner retry after navigation or reload.
  const cancelled = login?.phase === "cancelled" && !login.cancellationPending && login.website !== null;
  const hasFields = editing && form !== null && form.step !== "waiting" && login?.phase !== "checking" && login?.phase !== "verifying" && !(active && form.step === "browser");
  const signInNeeded = supported !== false && (active || cancelled || pending === "restart" || login?.phase === "account_required" || login?.cancellationPending || editing || continuationWaiting
    || (login?.phase === "not_saved" && (request !== null || observedHandoff.current))
    || (request !== null && !notified.current && login?.phase !== "cancelled")
    || (observedHandoff.current && !notified.current));
  const dismissed = login?.phase === "cancelled" && dismissedRevision !== null && dismissedRevision === (login.revision ?? null);
  if (!enabled || !signInNeeded || dismissed) return null;
  let websiteName = "Website sign-in";
  try { websiteName = new URL(website).hostname || websiteName; } catch { /* The website may not be open yet. */ }
  const accountName = form?.accountType === "text" ? "email or username" : "email";
  const stepMessages: Record<api.PrivateBrowserLoginForm["step"], string> = {
    email: `Enter your ${accountName} to continue.`, email_password: `Enter your ${accountName} and password.`, password: "Enter your password.",
    code: "Enter the verification code.", fields: "Enter the details this website asks for.", browser: "Open the Browser and finish signing in there.",
    waiting: "Waiting for the website. Puffle checks automatically."
  };
  // In-progress steps show the working Puffle; the text stays for screen readers.
  let busy = (request !== null && !active && !cancelled && !editing && !observedHandoff.current) || login?.message === undefined;
  let status = request !== null && !active && !cancelled && !editing && !observedHandoff.current
    ? "Preparing private sign-in…" : login?.message ?? "Checking website sign-in…";
  if (pending === "saved") { status = "Signing in with your saved login…"; busy = true; }
  else if (pending === "submit") { status = form?.step === "email" ? "Sending your email…" : form?.step === "code" ? "Submitting your code…" : "Signing in…"; busy = true; }
  else if (pending === "retry") { status = "Saving for other chats…"; busy = true; }
  else if (pending === "cancel") { status = "Stopping…"; busy = true; }
  else if (pending === "restart") { status = "Starting sign-in again…"; busy = true; }
  else if (pending === "finish") { status = "Finishing private entry…"; busy = true; }
  else if (reconnecting) { status = "Reconnecting…"; busy = true; }
  else if (continuationWaiting) { status = "Reconnecting to continue…"; busy = true; }
  else if (login?.phase === "verifying" || login?.phase === "checking") {
    status = verificationDelayed ? "Account verification has not finished. Open Browser to check sign-in." : "Puffle is checking the website account…";
    busy = !verificationDelayed;
  }
  else if (editing && form && (active || login?.phase === "available" || !observedHandoff.current)) {
    status = form.step === "browser" && !active ? "Enter your account, then finish sign-in privately in Browser." : stepMessages[form.step];
    busy = false;
  }
  else if (login?.phase === "private") { status = "Complete the next sign-in step. Puffle checks automatically."; busy = false; }
  else if (login?.reuseUnsupported) { status = "Website task blocked. Puffle could not reuse this sign-in."; busy = false; }
  const cancellationStuck = login?.cancellationPending || (cancellationRequested.current && login?.phase !== "cancelled");
  // With nothing to fill in, Cancel sits beside Open Browser.
  const cancelInHeader = (active && !hasFields) || continuationWaiting || (reconnecting && !hasFields && !cancellationStuck && !cancelled);
  const cancelButton = <ActionButton size="sm" variant="outline" aria-label="Cancel sign-in and stop task" disabled={pending === "cancel"} onClick={() => void cancel()}>Cancel</ActionButton>;
  const showOpenBrowser = (active || editing || error !== null) && (!busy || error !== null);
  const showStatus = error === null || login?.phase === "ready";
  const headerActions = cancelInHeader || showOpenBrowser ? <>
    {cancelInHeader && cancelButton}
    {active && !hasFields && login?.phase === "private" && form?.step === "browser" && <ActionButton size="sm" variant="outline" disabled={pending !== null} onClick={() => void finishEntry()}>I&apos;ve finished</ActionButton>}
    {showOpenBrowser && <ActionButton size="sm" variant={active && !hasFields && form?.step === "browser" ? "primary" : "outline"} disabled={login?.phase === "checking" || pending !== null} onClick={openBrowser}><GlobeIcon />Open Browser</ActionButton>}
  </> : undefined;
  const dismissError = () => setError(null);
  const tryAgain = () => {
    reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "try_again" });
    setError(null); setAttempt(value => value + 1);
  };
  return (
    <div className={cn(composerColumn, "shrink-0 pb-3")}>
      {/* Scrolls only on a short window, so its buttons stay reachable. */}
      {signInNeeded && <section aria-label="Website sign-in" className={cn(CHAT_CARD_SURFACE, "grid max-h-[70dvh] grid-cols-1 gap-4 overflow-y-auto p-4 text-body")}>
        <ChatCardHeader icon={busy && error === null ? <PuffleMark animate="bob" /> : <KeyIcon />} title={editing ? `Sign in to ${websiteName}` : websiteName} action={headerActions}>
          {showStatus && <ChatCardDescription className={cn(((busy && login?.phase !== "verifying" && login?.phase !== "checking") || (hasFields && form !== null && form.step !== "code" && status === stepMessages[form.step])) && "sr-only")} role="status">{status}</ChatCardDescription>}
          {savedNotice !== null && <ChatCardDescription role="status">{savedNotice}</ChatCardDescription>}
        </ChatCardHeader>
        {editing && form?.token && (form.savedLogin?.choices.length ?? 0) > 1 && chosenLogin === null && pending !== "saved" && (
          <div aria-label="Saved logins" className={CHAT_CARD_FIELD_LABEL} role="group">
            Use existing login
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {form.savedLogin!.choices.map(choice => (
                <button
                  className={cn(CHAT_CARD_INSET, "grid min-w-0 cursor-pointer gap-0.5 py-2.5 text-left transition-colors hover:border-input hover:bg-[var(--hover)] disabled:cursor-default disabled:opacity-50")}
                  disabled={pending !== null || browserBusy || reconnecting}
                  key={choice.scope}
                  onClick={() => void submitSaved(form, choice.scope)}
                  type="button"
                >
                  <span className="text-action text-puffle">{choice.scope === "organization" ? "Organization" : "Personal"}</span>
                  <span className="truncate text-caption text-puffle-muted">{savedLoginAccount(choice.note) ?? `Login for ${websiteName}`}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {login?.phase === "not_saved" && login.website !== null && login.account !== null && !login.reuseUnsupported && restartWebsite === null && (
          <ChatCardFooter>
            {cancelButton}
            <ActionButton size="sm" variant="outline" onClick={openBrowser}><GlobeIcon />Open Browser</ActionButton>
            <ActionButton size="sm" variant="primary" disabled={pending !== null || browserBusy} onClick={() => void retrySave()}>Retry saving</ActionButton>
          </ChatCardFooter>
        )}
        {hasFields && form && <PrivateLoginFields key={`${sessionId}:${form.website}:${form.step}:${active}:${JSON.stringify(form.fields?.map(field => [field.label, field.type]) ?? null)}`} form={form} initial={!active}
          account={login?.account ?? null} canSubmit={!reconnecting && (!!form.token || restartWebsite !== null)}
          save={save} canManageOrganization={canManageOrganization} onSaveChange={setSave}
          disabled={pending !== null || browserBusy} onSubmit={submit} onCancel={() => void cancel()} />}
        {!cancelInHeader && cancellationStuck ? (
          <ChatCardFooter>
            <ActionButton size="sm" variant="outline" disabled={pending !== null} onClick={() => void cancel()}>Retry sign-in cancellation</ActionButton>
          </ChatCardFooter>
        ) : cancelled && pending === null ? (
          <ChatCardFooter>
            <ActionButton size="sm" variant="outline" onClick={() => { reportBrowserLoginCard("action_clicked", { ...stateProperties(), action: "dismiss" }); setDismissedRevision(login.revision ?? null); }}>Dismiss</ActionButton>
            <ActionButton size="sm" variant="primary" onClick={() => void restart()}>Sign in again</ActionButton>
          </ChatCardFooter>
        ) : null}
        {error !== null && <ChatCardError message={error} disabled={pending !== null} onDismiss={dismissError} onRetry={tryAgain} />}
      </section>}
    </div>
  );
}
