"use client";

import { connectionLabel } from "../../../../agent/lib/connection-display-name";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { LoaderIcon } from "@/components/ui/icons";
import type { TranscriptToolPart as EveDynamicToolPart } from "@/lib/transcript-message";
import { ActionButton } from "@/components/ui/action-button";
import { StatusDot } from "@/components/ui/status-dot";
import { formControlClass } from "@/components/ui/form-control";
import { Modal } from "@/components/ui/modal";
import { connectPlugin, listChannels, listConnections, peekConnections, savePluginKey, savePluginOAuthApp, type ConnectStart, type ConnectionScope, type ExternalConnection, type KeyField } from "@/lib/console-api";
import { connectionActionDisplay, connectionProblemDisplay, connectionFailureDisplay, connectionRecoveryDisplays, type ConnectionRecoveryDisplay } from "../../../../agent/lib/connection-card-display";
import { useSupportEmail } from "@/lib/use-support-email";
import { CredentialSetupGuide, credentialFieldLabel, credentialFieldPlaceholder } from "./connection-setup-note";
import { ConnectorBrand } from "./connector-brand";
import { useGoogleConnectionConsent } from "./google-connection-consent";
import { AUTHORIZATION_TTL_MS, authorizationAttemptKey, connectAttemptKey, readAuthorizationAttempt, readAuthorizationResult, readConnectAttempt, saveAuthorizationAttempt, saveConnectAttempt } from "@/lib/connection-authorization";
import { reportConnectionReadFailure } from "@/lib/connection-read-telemetry";
import { announceAccountChange } from "@/lib/connection-changes";
import { cn } from "@/lib/utils";
import { CHAT_CARD_ROW, CHAT_CARD_SURFACE, CHAT_DIALOG_FIELD_LABEL, ChatCardAlert, ChatCardFooter } from "./chat-card";

export const CREDENTIAL_CONTROL = cn(formControlClass, "h-9");

export function isConnectionPart(part: EveDynamicToolPart): boolean {
  if (part.toolName === "run") return part.state === "output-available" && part.partial !== true && connectionRecoveryDisplays(part.output).length > 0;
  if (part.toolName !== "workspace") return false;
  if (typeof part.input === "object" && part.input !== null && (part.input as { action?: unknown }).action === "connection_connect") return true;
  return part.state === "output-available" && (connectionActionDisplay(part.output) !== undefined || connectionFailureDisplay(part.output) !== undefined);
}

export function ConnectionCardFrame({ integration, name, address, connected = false, checking = false, cancelled = false, connectedAction, children }: {
  integration: string; name: string; address?: string | null; connected?: boolean;
  /** The account has not been read yet: neither a Connect action nor Connected. */
  checking?: boolean;
  /** Abandoned or superseded: shown faded, never as a live action. */
  cancelled?: boolean;
  connectedAction?: ReactNode; children?: ReactNode;
}) {
  return <div className={cn(CHAT_CARD_SURFACE, CHAT_CARD_ROW, "not-prose w-full min-w-0 text-body", cancelled && "opacity-60")}>
    <ConnectorBrand integration={integration} name={name} address={address} />
    <span className="min-w-0 flex-1 break-words text-item-title">{connected || (checking && !cancelled) ? name : `Connect to ${name}`}</span>
    {cancelled ? <span className="shrink-0 text-caption text-puffle-muted" role="status">Cancelled</span>
      : connected ? <span className="flex shrink-0 items-center gap-1.5 text-caption text-puffle-muted" role="status">
        <StatusDot tone="success" />Connected
      </span>
      : checking ? <span className="flex shrink-0 items-center gap-1.5 text-caption text-puffle-muted" role="status">
        <LoaderIcon className="size-3.5 animate-spin" />Checking...
      </span> : children}
    {connected && !cancelled && connectedAction}
  </div>;
}

export function CredentialDialog({ name, open, onOpenChange, children }: {
  name: string; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode;
}) {
  if (!open) return null;
  return <Modal
    className="max-h-[85dvh] overflow-y-auto sm:max-w-md"
    description="Enter your connection details securely. They stay out of the conversation."
    layout="stack"
    onClose={() => onOpenChange(false)}
    title={`Connect ${name}`}
  >
    {children}
  </Modal>;
}

// One failed background check is not worth a red line: a read can stall while
// the provider tab has focus and succeed on the next try.
const CHECK_FAILURES_BEFORE_NOTICE = 3;
const CHECK_RETRY_MS = 1_000;
const CHECK_FAILED = "Could not check the connection. Try again.";
// Every check rebuilds the workspace's whole inventory on the server, so only a
// sign-in this card just started polls quickly. A card restored from history
// checks on focus and otherwise slowly, and a hidden tab does not poll at all:
// a provider callback still reaches it, and returning to the tab checks at once.
const CHECK_ACTIVE_MS = 2_000;
const CHECK_RESTORED_MS = 10_000;
// How long this card's own sign-in may outlast a chat record that reads as
// abandoned: the provider sign-in link is not usable for longer than this.
const OWN_SIGN_IN_GRACE_MS = 10 * 60_000;
const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

// Starting a connection is a person's click, not a background check, and the
// inventory read behind it routinely takes several seconds to assemble.
const START_READ_TIMEOUT_MS = 45_000;

function actionFailureMessage(cause: unknown, fallback: string): string {
  // A browser timeout carries the browser's own wording, such as "signal timed out".
  if (cause instanceof DOMException && cause.name === "TimeoutError") return "This is taking longer than expected. Try again.";
  return cause instanceof Error ? cause.message : fallback;
}

/** Provider URLs and form fields come from the authenticated API on click, never from streamed prose. */
export function ConnectionCard({ part, enabled, running, sessionId, reconnectLabel }: { part: EveDynamicToolPart; enabled: boolean; running: boolean; sessionId?: string; reconnectLabel?: string }) {
  const recovery = part.toolName === "run" && part.state === "output-available" && part.partial !== true ? connectionRecoveryDisplays(part.output) : [];
  if (recovery.length > 0) return <div className="flex flex-col gap-2">{recovery.map(item => <RecoveryConnectionCard key={`${item.service}:${item.scope}:${item.accountId ?? ""}`} part={part} recovery={item} enabled={enabled} sessionId={sessionId} />)}</div>;
  const output = part.state === "output-available" ? connectionActionDisplay(part.output) : undefined;
  if (output?.purpose === "messaging") return <SlackMessagingCard enabled={enabled} />;
  return <ToolConnectionCard part={part} enabled={enabled} running={running} sessionId={sessionId} reconnectLabel={reconnectLabel} />;
}

function RecoveryConnectionCard({ part, recovery, enabled, sessionId }: { part: EveDynamicToolPart; recovery: ConnectionRecoveryDisplay; enabled: boolean; sessionId?: string }) {
  const target: EveDynamicToolPart = { type: "dynamic-tool", toolName: "workspace", toolCallId: `recovery:${part.toolCallId}:${recovery.service}:${recovery.scope}:${recovery.accountId ?? ""}`,
    state: "output-available", input: { action: "connection_connect", integration: recovery.service, scope: recovery.scope },
    output: { ok: true, status: recovery.accountId ? "connected" : "sign_in", service: recovery.service, scope: recovery.scope,
      ...(recovery.accountId ? { accountId: recovery.accountId, reauthorize: true } : {}) } };
  return <div className="flex flex-col gap-2">
    <ToolConnectionCard part={target} enabled={enabled} running={false} sessionId={sessionId} reconnectLabel="Reconnect" requiredAccount={recovery.accountId} recovery />
    {recovery.accountId && <p className="text-caption text-puffle-muted">Reconnect the original account for this task. Connecting does not repeat failed work or change the task’s saved account.</p>}
  </div>;
}

/** Slack's bot installation is a channel connection, separate from an Executor tool account. */
function SlackMessagingCard({ enabled }: { enabled: boolean }) {
  const [connected, setConnected] = useState(false);
  const [href, setHref] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    let checking = false;
    const check = async () => {
      if (!live || checking) return;
      checking = true;
      clearTimeout(timer);
      try {
        const slack = (await listChannels()).find(channel => channel.id === "slack");
        if (!live) return;
        setConnected(slack?.configured === true);
        const url = slack?.connect ? new URL(slack.connect.href, window.location.origin) : null;
        setHref(url?.origin === window.location.origin && url.pathname === "/api/slack/install" ? url.href : null);
        setError(null);
        if (slack?.configured) { setWaiting(false); return; }
      } catch {
        if (live) setError("Could not check the Slack installation. Refresh this chat to try again.");
      } finally {
        checking = false;
      }
      if (live && ++checks < 90) timer = setTimeout(check, 2_000);
      else if (live && waiting) { setWaiting(false); setError("Slack has not confirmed the installation yet. Finish in the Slack tab, then try again."); }
    };
    const refresh = () => { checks = 0; void check(); };
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    void check();
    return () => {
      live = false; clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [waiting]);
  return <div className="flex flex-col gap-2">
    <ConnectionCardFrame integration="slack" name="Slack" connected={connected}>
      <ActionButton size="sm" variant="primary" disabled={!enabled || href === null} onClick={() => {
        if (href) { window.open(href, "_blank", "noopener,noreferrer"); setWaiting(true); }
      }}>{waiting ? "Continue sign-in" : "Connect"}</ActionButton>
    </ConnectionCardFrame>
    {waiting && <p className="text-caption text-puffle-muted" role="status">Approve the Puffle bot in Slack. This card updates when Slack confirms the installation.</p>}
    {error && <ChatCardAlert>{error}</ChatCardAlert>}
  </div>;
}

function ToolConnectionCard({ part, enabled, running, sessionId, reconnectLabel = "Reauthorize", requiredAccount, recovery = false }: { part: EveDynamicToolPart; enabled: boolean; running: boolean; sessionId?: string; reconnectLabel?: string; requiredAccount?: string; recovery?: boolean }) {
  const supportEmail = useSupportEmail();
  const input = (typeof part.input === "object" && part.input !== null ? part.input : {}) as { integration?: unknown; scope?: unknown };
  const display = part.state === "output-available" ? connectionActionDisplay(part.output) : undefined;
  const problem = part.state === "output-available" ? connectionProblemDisplay(part.output) : undefined;
  const [copied, setCopied] = useState(false);
  const reference = part.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 96);
  const output = part.state === "output-available" && typeof part.output === "object" && part.output !== null
    ? part.output as { ok?: unknown; status?: unknown; accountId?: unknown; previousAccounts?: unknown; reason?: unknown } : null;
  const failure = part.state === "output-available" ? connectionFailureDisplay(part.output) : undefined;
  const integration = display?.service ?? (typeof failure?.service === "string" ? failure.service : undefined) ?? (typeof input.integration === "string" && /^[a-z0-9_-]{1,64}$/i.test(input.integration) ? input.integration : null);
  const scope: ConnectionScope = display?.scope ?? (failure?.scope === "workspace" ? "workspace" : input.scope === "workspace" ? "workspace" : "personal");
  const pending = part.state === "input-streaming" || part.state === "input-available" || (part.state === "output-available" && part.partial === true);
  const ready = !pending && output?.ok === true;
  const attemptKey = typeof window !== "undefined" && integration && display?.reauthorize && display.accountId && part.toolCallId
    ? authorizationAttemptKey(window.location.pathname, part.toolCallId, integration, display.accountId) : null;
  const connectKey = typeof window !== "undefined" && integration && part.toolCallId
    ? connectAttemptKey(window.location.pathname, part.toolCallId, integration) : null;
  const [restored] = useState(() => ({ authorization: readAuthorizationAttempt(attemptKey), connect: readConnectAttempt(connectKey) }));
  const baseline = useRef<Set<string> | null>(restored.connect ? new Set(restored.connect.baseline) : null);
  const completedAccount = useRef<string | null>(restored.connect?.accountId ?? null);
  const reauthorizing = useRef<ExternalConnection | null>(restored.authorization?.account ?? null);
  // Finishing a half-set-up account is a first connection, not an update.
  const replacedWorkingAccount = () => reauthorizing.current !== null && reauthorizing.current.invocationEnabled !== false;
  const authorizationState = useRef<string | null>(restored.authorization?.state ?? null);
  const ownSignInAt = useRef<number | null>(restored.connect?.startedAt ?? (restored.authorization ? restored.authorization.expiresAt - AUTHORIZATION_TTL_MS : null));
  const [cached] = useState(() => ready ? peekConnections(sessionId) : undefined);
  const cachedService = cached?.external.status === "ready" ? cached.external.integrations.find(item => item.slug === integration) : undefined;
  const [account, setAccount] = useState<ExternalConnection | null>(() => matchingAccount(cachedService?.connections ?? []) ?? null);
  const [name, setName] = useState(integration ? connectionLabel(integration, cachedService?.label) : cachedService?.label ?? "service");
  const [address, setAddress] = useState<string | null>(cachedService?.displayUrl ?? null);
  const [connected, setConnected] = useState(account !== null && account.invocationEnabled !== false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(restored.authorization !== null);
  const [url, setUrl] = useState<string | null>(restored.authorization?.url ?? null);
  const [fields, setFields] = useState<KeyField[] | null>(null);
  const [kind, setKind] = useState<"key" | "oauth_app">("key");
  const [oauthRedirectUrl, setOAuthRedirectUrl] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(cached?.canManage ?? false);
  const confirmedDead = useRef(false);
  const [dead, setDead] = useState(() => {
    const ownAttempt = baseline.current !== null || authorizationState.current !== null || reauthorizing.current !== null;
    const inProgress = ownAttempt && waiting && ownSignInAt.current !== null && Date.now() - ownSignInAt.current < OWN_SIGN_IN_GRACE_MS;
    return (!recovery || ownAttempt) && !(ownAttempt && connected) && !inProgress && (cached?.dead.includes(integration ?? "") ?? false);
  });
  const [updated, setUpdated] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  // A cached answer paints immediately, but the mount check still verifies it.
  const [checked, setChecked] = useState(cached !== undefined);
  // Set when this card starts or completes a sign-in: the next check must not
  // join a read that started before that change was saved.
  const freshAfterSignIn = useRef(false);
  const announcedAccount = useRef<string | null>(null);
  // After a completed sign-in the account can stay disabled briefly while its
  // setup finishes; keep checking at the active pace until it is ready.
  const settlingAfterSignIn = useRef(false);
  const inFlight = useRef(false);

  function matchingAccount(connections: ExternalConnection[]): ExternalConnection | undefined {
    const historicalAccountId = requiredAccount ?? completedAccount.current ?? (reauthorizing.current !== null
      ? `${reauthorizing.current.owner}.${reauthorizing.current.name}`
      : baseline.current === null && output?.status === "connected" && typeof output.accountId === "string"
      ? output.accountId : undefined);
    const accounts = connections.filter(account => historicalAccountId !== undefined || (scope === "workspace" ? account.member === null : account.member !== null));
    return accounts.find(account => {
      const id = `${account.owner}.${account.name}`;
      if (historicalAccountId !== undefined) return id === historicalAccountId;
      const previous = baseline.current ?? (Array.isArray(output?.previousAccounts) && output.previousAccounts.every(item => typeof item === "string") ? new Set(output.previousAccounts) : null);
      return previous !== null && !previous.has(id);
    });
  }

  useEffect(() => {
    const saved = readAuthorizationAttempt(attemptKey);
    if (!saved || `${saved.account.owner}.${saved.account.name}` !== display?.accountId) return;
    reauthorizing.current = saved.account;
    authorizationState.current = saved.state;
    // The restored attempt keeps the grace it had left, never a fresh one.
    ownSignInAt.current = saved.expiresAt - AUTHORIZATION_TTL_MS;
    setUrl(saved.url);
    setWaiting(true);
  }, [attemptKey, display?.accountId]);

  // A connect this card started survives a reload, so the card still knows
  // which new account is its own and can recover from a stale abandoned record.
  useEffect(() => {
    if (baseline.current !== null) return;
    const saved = readConnectAttempt(connectKey);
    if (!saved) return;
    baseline.current = new Set(saved.baseline);
    ownSignInAt.current = saved.startedAt;
    completedAccount.current = saved.accountId ?? null;
  }, [connectKey]);

  useEffect(() => {
    if (!integration || !ready) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let checks = 0;
    let failures = 0;
    let checking = false;
    const check = async () => {
      if (!live || checking) return;
      checking = true;
      clearTimeout(timer);
      const startedAt = performance.now();
      let failed = false;
      const wantFresh = freshAfterSignIn.current;
      try {
        const fresh = await listConnections({ session: sessionId, ...(wantFresh ? { fresh: true } : {}) });
        if (!live) return;
        // Only the check that asked for the fresh read consumes the request,
        // never an older check that finishes after it.
        if (wantFresh) freshAfterSignIn.current = false;
        if (fresh.external.status !== "ready") throw new Error("Connections unavailable");
        failures = 0;
        setCanManage(fresh.canManage);
        const service = fresh.external.integrations.find(item => item.slug === integration);
        setAddress(service?.displayUrl ?? null);
        // Once this card starts another connection, track that attempt instead
        // of the account recorded in the historical tool result.
        const match = matchingAccount(service?.connections ?? []);
        // A ready account is proof the setup finished, even when the chat's
        // setup record still reads as abandoned because its turn had ended.
        // Only this card's own attempt counts: an account another card, chat or
        // settings page created must never revive a superseded or abandoned card.
        const ownAttempt = baseline.current !== null || authorizationState.current !== null || reauthorizing.current !== null;
        // A sign-in this card opened, or just completed while its account
        // finishes setup, is in progress, not abandoned, for a bounded time.
        const finished = ownAttempt && match !== undefined && match.invocationEnabled !== false;
        const inProgress = ownAttempt && (waiting || settlingAfterSignIn.current)
          && ownSignInAt.current !== null && Date.now() - ownSignInAt.current < OWN_SIGN_IN_GRACE_MS;
        if ((!recovery || ownAttempt) && !finished && !inProgress && (confirmedDead.current || fresh.dead.includes(integration))) {
          // Its setup was abandoned or superseded: the card is a tombstone,
          // never a live action the person can still click.
          confirmedDead.current = true;
          setDead(true);
          return;
        }
        confirmedDead.current = false;
        if (dead) setDead(false);
        if (finished && match) {
          // A new account this card's own attempt made finished outside every
          // cached read of the accounts, so Plugins must not paint the inventory
          // it held from before it. A reconnect matches an account that existed
          // before it began, so only its callback announces it. A recovery card
          // that already recorded its finished account announced it then.
          const finishedAccount = `${match.owner}.${match.name}`;
          if (reauthorizing.current === null && completedAccount.current === null && announcedAccount.current !== finishedAccount) {
            announcedAccount.current = finishedAccount;
            announceAccountChange();
          }
          // A missing-service recovery has no account in its saved tool result.
          // Keep only its completed identity, then check live inventory on reload.
          if (recovery && requiredAccount === undefined) {
            completedAccount.current = `${match.owner}.${match.name}`;
            saveConnectAttempt(connectKey, { baseline: [], startedAt: ownSignInAt.current ?? Date.now(), accountId: completedAccount.current });
          } else {
            saveConnectAttempt(connectKey, null);
          }
        }
        if (service?.label) setName(integration ? connectionLabel(integration, service.label) : service.label);
        if (match) {
          setAccount(match);
          setConnected(match.invocationEnabled !== false);
          if (match.invocationEnabled !== false) settlingAfterSignIn.current = false;
          if (match.invocationEnabled === false) {
            // A profile exists before OAuth completes. Keep an active sign-in
            // available while the provider tab is open or its popup was blocked.
            if (authorizationState.current === null) {
              setWaiting(false);
              setUrl(null);
            }
            // Keep polling: normal OAuth completion may still be installing
            // restrictions, including when this card was restored after reload.
          } else if (reauthorizing.current === null || (!waiting && authorizationState.current === null)) {
            // A saved account predates this attempt. Only its matching callback
            // can confirm that authorization was updated.
            setWaiting(false);
            setUrl(null);
            setError(current => current === CHECK_FAILED ? null : current);
            return;
          }
        } else {
          setConnected(false);
          setAccount(null);
        }
        setError(current => current === CHECK_FAILED ? null : current);
      } catch (cause) {
        if (live) {
          failed = true;
          failures += 1;
          if (failures === 1 || failures === CHECK_FAILURES_BEFORE_NOTICE) reportConnectionReadFailure("connection_card", cause, startedAt, failures);
          if (failures >= CHECK_FAILURES_BEFORE_NOTICE) setError(CHECK_FAILED);
        }
      } finally {
        checking = false;
        // A read that answered, or one that has failed enough to show its
        // notice, ends the first check; the card then offers Connect as usual.
        if (live && (!failed || failures >= CHECK_FAILURES_BEFORE_NOTICE)) setChecked(true);
      }
      if (live && pageHidden()) return;
      // Retry a failed check quickly, even on a card that would otherwise stop polling.
      if (live && failed && failures < CHECK_FAILURES_BEFORE_NOTICE) {
        timer = setTimeout(scheduledCheck, CHECK_RETRY_MS);
        return;
      }
      // A pending card can be restored before sign-in finishes in another tab.
      // Its local button state is gone, but the saved request still needs checks.
      const active = waiting || settlingAfterSignIn.current;
      if (live && (active || output?.status === "sign_in" || output?.status === "needs_oauth_app") && ++checks < 90) {
        timer = setTimeout(scheduledCheck, active ? CHECK_ACTIVE_MS : CHECK_RESTORED_MS);
      } else if (live && waiting) {
        setWaiting(false);
        setError("Sign-in has not been confirmed yet. Finish in the provider tab, then check again.");
      }
    };
    // A timed check never reads while the tab is hidden; becoming visible,
    // focus and a completed sign-in still check at once.
    function scheduledCheck() { if (!pageHidden()) void check(); }
    const refresh = () => { checks = 0; void check(); };
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
      else clearTimeout(timer);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    if (!pageHidden()) void check();
    return () => {
      live = false; clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [integration, ready, scope, output?.status, output?.accountId, waiting, refreshVersion, dead, sessionId, connectKey, requiredAccount, recovery]);

  useEffect(() => {
    if (!integration) return;
    const channelName = integration === "github" ? "puffle-github-connect" : "puffle-oauth-connect";
    const complete = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const result = value as { state?: unknown; integration?: unknown; outcome?: unknown };
      if (!authorizationState.current || result.state !== authorizationState.current
        || (integration !== "github" && result.integration !== integration)
        || (result.outcome !== "connected" && result.outcome !== "failed")) return;
      authorizationState.current = null;
      saveAuthorizationAttempt(attemptKey, null);
      if (result.outcome === "failed") saveConnectAttempt(connectKey, null);
      setWaiting(false);
      setUrl(null);
      if (result.outcome === "failed") {
        setError("Authorization was not updated. Try again to get a new link.");
      } else {
        setUpdated(replacedWorkingAccount());
        setError(null);
        // The provider confirmed this sign-in, new account or reconnect.
        announceAccountChange();
        freshAfterSignIn.current = true;
        settlingAfterSignIn.current = true;
        ownSignInAt.current = Date.now();
        setRefreshVersion(version => version + 1);
      }
    };
    const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(channelName);
    if (channel) channel.onmessage = event => complete(event.data);
    const recover = () => {
      const result = authorizationState.current && readAuthorizationResult(authorizationState.current);
      if (result && result.channel === channelName) complete(result);
    };
    window.addEventListener("focus", recover);
    window.addEventListener("storage", recover);
    document.addEventListener("visibilitychange", recover);
    recover();
    return () => {
      channel?.close();
      window.removeEventListener("focus", recover);
      window.removeEventListener("storage", recover);
      document.removeEventListener("visibilitychange", recover);
    };
  }, [integration, attemptKey, connectKey]);

  const accept = (result: ConnectStart) => {
    if (result.status === "connected") {
      freshAfterSignIn.current = true;
      settlingAfterSignIn.current = true;
      setRefreshVersion(version => version + 1);
      setConnected(true); setFields(null); setUrl(null); setWaiting(false);
      setUpdated(replacedWorkingAccount() || requiredAccount !== undefined);
      return;
    }
    if (result.status === "sign_in") {
      const parsed = new URL(result.url);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error("The provider returned an invalid sign-in address.");
      authorizationState.current = result.connectionState ?? (integration === "github" ? parsed.searchParams.get("state") : null);
      if (reauthorizing.current && authorizationState.current) {
        const { owner, name, member, invocationEnabled } = reauthorizing.current;
        saveAuthorizationAttempt(attemptKey, { state: authorizationState.current, url: result.url,
          account: { owner, name, member, label: null, invocationEnabled: invocationEnabled !== false }, expiresAt: Date.now() + AUTHORIZATION_TTL_MS });
      }
      setFields(null);
      setUrl(result.url);
      // The account this sign-in creates was saved after any read in flight.
      freshAfterSignIn.current = true;
      setWaiting(true);
      // Keep the conversation in place and retain a retry action if the popup is blocked.
      window.open(result.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (result.status === "needs_key" || result.status === "needs_oauth_app") {
      setKind(result.status === "needs_key" ? "key" : "oauth_app");
      setOAuthRedirectUrl(result.status === "needs_oauth_app" ? `${window.location.origin}/api/connections/oauth/callback` : "");
      setFields(result.fields);
      setValues(Object.fromEntries(result.fields.flatMap(field => field.defaultValue === undefined ? [] : [[field.name, field.defaultValue]])));
      return;
    }
    setError("This connector needs more setup. Ask Puffle to prepare it, then try again.");
  };

  const googleConsent = useGoogleConnectionConsent(integration);
  const start = (requestedTarget?: ExternalConnection) => googleConsent.request(() => { void startConnection(requestedTarget); });
  const startConnection = async (requestedTarget?: ExternalConnection) => {
    if (!integration || !enabled || inFlight.current) return;
    inFlight.current = true;
    setBusy(true); setError(null); setUpdated(false);
    try {
      // Never join a shared read another view started earlier: its deadline began before this click.
      const fresh = await listConnections({ fresh: true, timeoutMs: START_READ_TIMEOUT_MS });
      if (fresh.external.status !== "ready") throw new Error("Could not check the current connections. Try again.");
      const connections = fresh.external.integrations.find(item => item.slug === integration)?.connections ?? [];
      const pendingTarget = matchingAccount(connections);
      const selected = requestedTarget ?? (requiredAccount !== undefined || pendingTarget?.invocationEnabled === false ? pendingTarget : undefined);
      const target = selected && connections.find(item => item.owner === selected.owner && item.name === selected.name);
      // A removed GitHub installation still has a stable provider identity.
      // The existing server flow binds authorization to that installation.
      const requiredInstallation = integration === "github" && requiredAccount
        ? /^(?:org|user)\.installation([0-9]{1,160})$/u.exec(requiredAccount)?.[1] : undefined;
      if (requiredAccount && !target && !requiredInstallation) {
        throw new Error("The original account is no longer available. Restore that account before continuing this task.");
      }
      if (requestedTarget && !target) {
        throw new Error("This account is no longer connected. Refresh this chat and try again.");
      }
      reauthorizing.current = target ?? null;
      completedAccount.current = null;
      authorizationState.current = null;
      saveAuthorizationAttempt(attemptKey, null);
      baseline.current = new Set(fresh.external.integrations.find(item => item.slug === integration)?.connections.map(account => `${account.owner}.${account.name}`));
      ownSignInAt.current = Date.now();
      saveConnectAttempt(connectKey, { baseline: [...baseline.current], startedAt: ownSignInAt.current });
      const connection = integration === "github" && (target?.github || requiredInstallation)
        ? `github-${requiredInstallation ?? target?.github?.installationId}` : target?.name;
      accept((await connectPlugin(integration, target ? target.member === null ? "workspace" : "personal" : scope, connection)).connect);
    } catch (cause) { setError(actionFailureMessage(cause, "Could not start the connection.")); }
    finally { inFlight.current = false; setBusy(false); }
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!integration || !enabled || inFlight.current || !fields?.every(field => values[field.name]?.trim())) return;
    inFlight.current = true;
    setBusy(true); setError(null);
    try {
      const target = reauthorizing.current;
      const targetScope = target ? target.member === null ? "workspace" : "personal" : scope;
      if (kind === "oauth_app") accept((await savePluginOAuthApp(integration, { clientId: values.clientId ?? "", clientSecret: values.clientSecret ?? "" }, targetScope, target?.name)).connect);
      else { await savePluginKey(integration, values, targetScope, undefined, target?.name); setConnected(true); setFields(null); setUpdated(replacedWorkingAccount()); }
    } catch (cause) { setError(actionFailureMessage(cause, "These details were not accepted. Please try again.")); }
    finally { setValues({}); inFlight.current = false; setBusy(false); }
  };

  if (!integration) return <p className="text-body text-puffle-muted" role="status">Preparing connection...</p>;
  if (dead) return <ConnectionCardFrame integration={integration} name={name} address={address} cancelled />;
  return <div className="flex flex-col gap-2">
    {googleConsent.dialog}
    <ConnectionCardFrame integration={integration} name={name} address={address} connected={connected} checking={ready && !checked && !problem && !busy && !url && !waiting} connectedAction={display?.reauthorize === true && account && <ActionButton size="sm" variant="outline" disabled={!enabled || !ready || busy || (account.member === null && !canManage)} onClick={() => {
      if (url) googleConsent.request(() => { window.open(url, "_blank", "noopener,noreferrer"); });
      else void start(account);
    }}>{busy ? "Preparing..." : url ? "Continue sign-in" : reconnectLabel}</ActionButton>}>
      {problem ? <span className="shrink-0 text-caption text-puffle-muted">Needs attention</span> : <ActionButton size="sm" variant="primary" disabled={!enabled || !ready || busy} onClick={() => {
        if (url) googleConsent.request(() => { window.open(url, "_blank", "noopener,noreferrer"); setWaiting(true); });
        else void start(account?.invocationEnabled === false ? account : undefined);
      }}>
        {(pending && running) || busy ? <><LoaderIcon className="animate-spin" />Preparing...</> : url ? "Continue sign-in" : requiredAccount ? reconnectLabel : "Connect"}
      </ActionButton>}
    </ConnectionCardFrame>
    {url && <ActionButton className="self-start" size="xs" variant="text" disabled={!enabled || busy} onClick={() => { void start(reauthorizing.current ?? undefined); }}>Get a new link</ActionButton>}
    {updated && <p className="text-caption text-puffle-muted" role="status">Authorization updated.</p>}
    {waiting && <p className="text-caption text-puffle-muted" role="status">Finish signing in in the provider tab. This card updates when your account is connected.</p>}
    {!enabled && <p className="text-caption text-puffle-muted">This chat is read-only.</p>}
    {problem && <ChatCardAlert actions={[
      { label: copied ? "Copied" : "Copy details", onClick: () => {
        navigator.clipboard.writeText(`Connection: ${integration}\nCode: ${problem.code}\nReference: ${reference}`)
          .then(() => { setCopied(true); }, () => { setError("Could not copy details. Use Contact support instead."); });
      } },
      { label: "Contact support", onClick: () => {
        window.location.href = `mailto:${supportEmail}?subject=${encodeURIComponent("Connection needs attention")}&body=${encodeURIComponent(`Connection: ${integration}\nCode: ${problem.code}\nReference: ${reference}`)}`;
      } }
    ]}>{problem.message}</ChatCardAlert>}
    {error && !fields && <ChatCardAlert>{error}</ChatCardAlert>}
    <CredentialDialog name={name} open={fields !== null} onOpenChange={open => { if (!open && !busy) { setFields(null); setValues({}); } }}>
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <CredentialSetupGuide integration={integration} kind={kind} name={name} redirectUrl={oauthRedirectUrl || undefined} />
        {fields?.map(field => <label className={CHAT_DIALOG_FIELD_LABEL} key={field.name}>
          {credentialFieldLabel(field.label)}
          {field.options ? <select className={CREDENTIAL_CONTROL} value={values[field.name] ?? field.defaultValue ?? ""} disabled={busy} onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))}>
            {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select> : <input className={cn(CREDENTIAL_CONTROL, "font-mono")} placeholder={credentialFieldPlaceholder(field.label)} type={field.secret === false ? "text" : "password"} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={8192} required disabled={busy} value={values[field.name] ?? ""} onChange={event => setValues(current => ({ ...current, [field.name]: event.target.value }))} />}
        </label>)}
        {error && <ChatCardAlert>{error}</ChatCardAlert>}
        <ChatCardFooter note={scope === "workspace" ? "Available to everyone in this workspace." : "Only you can use this account."}>
          <ActionButton type="submit" size="sm" variant="primary" disabled={!enabled || busy || !fields?.every(field => (values[field.name] ?? "").trim())}>{busy ? "Connecting..." : `Connect ${name}`}</ActionButton>
        </ChatCardFooter>
      </form>
    </CredentialDialog>
  </div>;
}
