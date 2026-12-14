"use client";

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Hint } from "@/components/ui/hint";
import { Notice } from "@/components/ui/notice";
import { warningText } from "@/components/ui/warning-tone";
import { ActionButton } from "@/components/ui/action-button";
import { OverflowHint } from "@/components/ui/overflow-hint";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import type {
  ConnectionScope,
  ExternalConnection,
  ExternalIntegration,
  ExternalInventory,
  GitHubConnectionSummary
} from "@/lib/console-api";
import {
  ApiError,
  cancelModelAccountConnect,
  connectModelAccount,
  connectPlugin,
  disconnectModelAccount,
  listConnections,
  listPluginTools,
  reconnectModelAccount,
  removePluginConnection,
  savePluginKey,
  savedKeyNote,
  savePluginOAuthApp,
  savePluginRule,
  saveModelProviderKey,
  removeModelProviderKey,
  getClaudeSubscriptionAccount,
  connectClaudeSubscriptionAccount,
  disconnectClaudeSubscriptionAccount,
  selectClaudeSubscriptionAccount,
  type ClaudeSubscriptionAccount,
  useModelAccountConnection,
  type KeyField,
  type ModelAccount,
  type ModelAccountLogin,
  type ModelProviderKey,
  type RuleChoice
} from "@/lib/console-api";
import { peekQuery, queryCacheEpoch, writeQuery } from "@/lib/query-cache";
import { githubAccountConnections, githubAccountFor, hasNewGitHubInstallation } from "@/lib/github-connection";
import {
  type ConnectionState
} from "@/lib/integration-catalog";
import {
  modelAccountLoginFailureReason,
  modelAccountLoginInFlight,
  modelAccountPresentation
} from "@/lib/model-account-presentation";
import { CredentialSetupGuide, credentialFieldLabel, credentialFieldPlaceholder } from "./connection-setup-note";
import { useGoogleConnectionConsent } from "./google-connection-consent";
import { providerAccountLabel } from "../../../../agent/lib/connection-account-label";
import {
  clearPendingModelLogin,
  getSessionStorage,
  ModelAccountLoadSequence,
  resolvePendingModelLogin,
  savePendingModelLogin,
  type PendingModelLogin
} from "@/lib/pending-model-login";
import { pluginToolRules, RULE_LABELS, visibleToolRules, type ToolRuleRow } from "@/lib/plugin-rules";
import { SearchBar } from "@/components/ui/search-bar";
import { usablePluginConnection, usablePluginConnections } from "@/lib/plugin-connections";
import { allowsAudience, canAddAccount } from "@/lib/connection-policy";
import { CopyIconButton, iconActionClassName } from "@/components/ui/copy-icon-button";
import { CheckIcon, ChevronDownIcon, EllipsisIcon, ExternalLinkIcon, InfoIcon, LoaderIcon, PencilIcon, PlusIcon, RefreshIcon, ReloadIcon, SettingsIcon, ShieldCheckIcon, UnplugIcon, UsersIcon } from "@/components/ui/icons";
import type { HTMLAttributes, MutableRefObject, ReactNode } from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  BrandTile,
  CodexMark
} from "./brand-icons";
import { ProviderMark } from "@/components/console/provider-marks.generated";
import { ConfirmDialog } from "./confirm-dialog";
import { Modal, ModalFooter } from "@/components/ui/modal";
import { OwnerAvatar } from "./owner-avatar";
import { UsageRing } from "./usage-ring";
import { usageSummary } from "./usage-summary";
import { ConnectionResult, ConnectProgress } from "./connection-pane/connection-result";
import { useCalmFlag } from "@/lib/use-calm-flag";
import { Collapse } from "@/components/ui/smooth-height";

function pendingAccountFromLogin(login: ModelAccountLogin, previous: ModelAccount | null = null): ModelAccount {
  const replaced = previous !== null && (previous.status === "active" || previous.status === "replacing")
    ? previous
    : null;
  return {
    status: replaced === null ? "pending" : "replacing",
    planType: replaced?.planType ?? null,
    serviceTier: replaced === null ? "managed_pattystack" : "linked_codex",
    connectedAt: replaced?.connectedAt ?? null,
    lastErrorCode: null,
    pendingRevocationToken: null,
    pendingLoginId: login.loginId,
    userCode: login.userCode || null,
    verificationUri: login.verificationUri || null,
    expiresAt: new Date(Date.now() + Math.max(0, login.expiresIn) * 1_000).toISOString(),
    selectedModel: replaced?.selectedModel ?? "codex",
    selectionErrorCode: replaced?.selectionErrorCode ?? null,
    modelOptions: replaced?.modelOptions ?? [],
    selectedConnectionPrincipalId: replaced?.selectedConnectionPrincipalId ?? null,
    connections: replaced?.connections ?? []
  };
}

function executorIsolated(inventory: ExternalInventory): boolean {
  return inventory.status === "ready" && inventory.isolation === "executor";
}

/** A fixed slot inside a rule's dropdown, after its value: a spinner while it saves, then a brief check. */
function RuleSaveStatus({ saving, saved }: { saving: boolean; saved: boolean }) {
  return (
    <span aria-live="polite" className="size-3.5 shrink-0 flex items-center justify-center" role="status">
      {saving ? (
        <LoaderIcon aria-label="Saving" className="size-3.5 animate-spin text-neutral-400 dark:text-[color:var(--puffle-text-muted)]" />
      ) : saved ? (
        <CheckIcon aria-label="Saved" className="size-3.5 text-emerald-600 dark:text-emerald-400 animate-in fade-in-0 duration-150" />
      ) : null}
    </span>
  );
}
const POLL_INTERVAL_MS = 2000;

/**
 * Opens a provider's own sign-in in its own tab, and says whether the browser
 * allowed it. The call happens after an answer from the server, so a pop-up
 * blocker can refuse it, and a refusal returns nothing rather than throwing.
 */
function openSignIn(url: string): Window | null {
  try {
    return window.open(url, "_blank", "noopener,noreferrer") ?? null;
  } catch {
    return null;
  }
}

function githubConnectionState(url: string): string | null {
  try {
    const state = new URL(url).searchParams.get("state");
    return state !== null && /^[A-Za-z0-9_-]{43}$/u.test(state) ? state : null;
  } catch {
    return null;
  }
}

export function ManageAccessDialog({
  connection,
  name,
  workspaceAccountAvailable = true,
  onCancel,
  onConfirm
}: {
  connection: ExternalConnection;
  name: string;
  workspaceAccountAvailable?: boolean;
  onCancel: () => void;
  onConfirm: (scope: ConnectionScope) => void;
}) {
  const currentScope: ConnectionScope = connection.member === null ? "workspace" : "personal";
  const [scope, setScope] = useState<ConnectionScope>(currentScope);
  const changing = scope !== currentScope;

  return (
    <Modal
      title={`Manage ${name} access`}
      maxWidth="md"
      brand={false}
      smoothHeight
      onClose={onCancel}
      secondaryAction={{ label: "Cancel", onClick: onCancel }}
      primaryAction={{ label: changing ? "Update access" : "Done", onClick: () => onConfirm(scope) }}
    >
      <div className="flex flex-col gap-2.5 py-1">
        <span className="text-chip text-puffle-muted">Choose access</span>
        <Select onValueChange={(value) => setScope(value as ConnectionScope)} value={scope}>
          <SelectTrigger
            aria-label={`${name} account access`}
            className="h-[36px] w-full rounded-[8px] border border-border bg-background px-3 text-body text-puffle shadow-none transition-colors hover:bg-muted dark:border-[var(--puffle-border-subtle)] dark:bg-[var(--puffle-field)] dark:hover:bg-[var(--puffle-field)]"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="w-[var(--radix-select-trigger-width)]">
            <SelectItem value="personal">Personal</SelectItem>
            <SelectItem value="workspace" disabled={currentScope !== "workspace" && !workspaceAccountAvailable}>Organization</SelectItem>
          </SelectContent>
        </Select>
        {currentScope !== "workspace" && !workspaceAccountAvailable && (
          <span className="text-body text-puffle-muted">{name} is already connected for everyone in your workspace. Manage or disconnect that account before sharing another.</span>
        )}
        {changing && (
          <span className="text-body text-puffle-muted">
            You will reconnect {name} once more to confirm who can use it. Puffle then disconnects the previous account, so only the new choice remains.
          </span>
        )}
      </div>
    </Modal>
  );
}

function ModalErrorBanner({
  error,
  onDismiss
}: {
  error: string | null;
  onDismiss?: () => void;
}) {
  if (error === null || error.trim() === "") return null;
  return <Notice className="mb-2.5 shrink-0" onDismiss={onDismiss} title={error} tone="error">{null}</Notice>;
}

interface PluginPanelProps {
  integration: ExternalIntegration;
  external: ExternalInventory;
  github: GitHubConnectionSummary | null;
  canManage: boolean;
  onExternalChanged: (external: ExternalInventory) => void;
  onGitHubChanged: (github: GitHubConnectionSummary | null) => void;
  description?: string;
  onClose?: () => void;
  onError?: (error: string | null) => void;
  initialView?: "permissions" | "accounts";
  /** The connection scope the panel starts on for a brand-new connection. */
  defaultScope?: ConnectionScope;
  /** Open new-account setup even when this connector already has saved accounts. */
  startNewAccount?: boolean;
  /** Starts the connection at once, showing progress instead of a "Connect" step first. */
  autoStart?: boolean;
  /** The exact account being opened, re-authorized, or moved to another scope. */
  targetConnection?: ExternalConnection;
  /** This account is being replaced with the selected access level. */
  accessChangeScope?: ConnectionScope;
  /** Called after the replacement account has been saved. */
  onAccessChangeConnected?: (external: ExternalInventory) => void;
  /**
   * "connect" lays a new account out for the plugin connect window: the
   * progress and key form inside one framed box, then one full-width button.
   */
  variant?: "dialog" | "connect";
  /** What the connect box shows before anything has started. */
  intro?: ReactNode;
  /** Whether a connection is being started or waited on, so the window can lock its choices. */
  onBusyChange?: (busy: boolean) => void;
  /** Whether Connect can be pressed now, so the window shows the choices made before it only then. */
  onReadyChange?: (ready: boolean) => void;
}

/**
 * One plugin, opened: which accounts it has, a button to add one, and what Puffle
 * may do with it.
 *
 * Permissions are here rather than in a list of their own because this is where
 * somebody is already looking when the question occurs to them. A change is
 * written where the rules actually live and the answer is read back, so what
 * this shows is what the next call will obey rather than what the browser hoped.
 */
export function PluginPanel({
  integration,
  external,
  github,
  canManage,
  onExternalChanged,
  onGitHubChanged,
  description,
  onClose,
  onError,
  initialView = "permissions",
  defaultScope,
  startNewAccount = false,
  autoStart = false,
  targetConnection,
  accessChangeScope,
  onAccessChangeConnected,
  variant = "dialog",
  intro,
  onBusyChange,
  onReadyChange
}: PluginPanelProps) {
  const [activeTab, setActiveTab] = useState<"permissions" | "accounts">(initialView);
  const googleConsent = useGoogleConnectionConsent(integration.slug);

  useEffect(() => {
    if (initialView) {
      setActiveTab(initialView);
    }
  }, [initialView]);

  const [failure, setFailure] = useState<string | null>(null);

  useEffect(() => {
    if (failure === null) return;
    const timer = setTimeout(() => {
      setFailure(null);
    }, 12000);
    return () => clearTimeout(timer);
  }, [failure]);

  const [note, setNote] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  // A pasted key that was accepted: the window says so before it closes, as a sign-in does.
  const [keyConnected, setKeyConnected] = useState(false);
  // An auto-started connection shows one progress view until the first answer arrives.
  const [preparing, setPreparing] = useState(autoStart);
  /** The exact account awaiting confirmation, and the one being removed. */
  const [removal, setRemoval] = useState<ExternalConnection | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  /** Whether a sign-in is open in another tab and this page is waiting for it. */
  const [waiting, setWaiting] = useState(false);
  /** The GitHub callback identifies its own tab with this opaque, one-time state. */
  const activeGitHubConnectionState = useRef<string | null>(null);
  const activeOAuthConnectionState = useRef<string | null>(null);
  /**
   * What this service asks for when it takes a key rather than a sign-in, and
   * what has been typed. Both live only as long as the form is open: the value
   * is posted once and this page never reads one back.
   */
  const [fields, setFields] = useState<KeyField[] | null>(null);
  const [credentialKind, setCredentialKind] = useState<"key" | "oauth_app">("key");
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [browserOrigin, setBrowserOrigin] = useState("");
  /**
   * The provider's own sign-in address, kept when the browser refused to open a
   * tab for it. A blocked pop-up is silent, so without this the page would
   * claim a tab it does not have.
   */
  const [signIn, setSignIn] = useState<string | null>(null);
  /** Whether the last attempt found nothing this page can offer to click. */
  const [unsupported, setUnsupported] = useState(false);
  /** Who gets the next account. GitHub supports both workspace and personal installs. */
  const [connectionScope, setConnectionScope] = useState<ConnectionScope>(
    defaultScope ?? "personal"
  );
  /**
   * How many rule writes have happened, and whether one is happening now. The
   * sign-in check reads the whole set of rules, so a read that overlapped a
   * write is thrown away rather than putting the old answer back.
   */
  const writes = useRef(0);
  const writing = useRef(false);
  const name = integration.label ?? integration.slug;
  const changingAccess = accessChangeScope !== undefined;
  const hasWorkspaceAccount = integration.connections.some(connection => connection.member === null)
    || (integration.slug === "github" && github?.accounts.some(account => account.member === null) === true);
  const workspaceAccountBlocked = connectionScope === "workspace" && hasWorkspaceAccount
    && (targetConnection?.member !== null || startNewAccount || changingAccess);
  // The plugin's own limits (lib/connection-policy): an audience it never
  // connects for, or a second personal account where only one is allowed.
  const addingAccount = startNewAccount || changingAccess || targetConnection === undefined;
  const policyBlocked = addingAccount && (connectionScope === "workspace"
    ? !allowsAudience(integration.slug, "workspace")
    : !canAddAccount(integration.slug, "personal", integration.connections.filter((connection) => connection.member !== null).length));
  const canStartConnection = external.status !== "failed" && !workspaceAccountBlocked && !policyBlocked
    && (integration.slug !== "vercel-api" || (targetConnection !== undefined && !startNewAccount && !changingAccess));
  const accessName = accessChangeScope === "workspace" ? "account for everyone in your workspace" : "account just for you";
  const connectedNote = changingAccess
    ? `${name} is now an ${accessName}.`
    : `${name} is connected.`;
  const usableConnections = usablePluginConnections(integration);
  const personalConnections = usableConnections.filter((connection) => connection.member !== null);
  const connected = usableConnections.length > 0 || (integration.slug === "github" && github !== null);
  const addingGitHubAccount = integration.slug === "github"
    && connected
    && targetConnection === undefined
    && !changingAccess;
  const addingPersonalSlackAccount = integration.slug === "slack"
    && connected
    && personalConnections.length === 0
    && targetConnection === undefined
    && !changingAccess;
  const accounts = usableConnections.length;
  const connectedExternalChanged = (fresh: ExternalInventory) => {
    onExternalChanged(fresh);
    if (changingAccess) onAccessChangeConnected?.(fresh);
    if (startNewAccount && fresh.status === "ready") onClose?.();
  };

  useEffect(() => setBrowserOrigin(window.location.origin), []);

  const busy = connecting || waiting || preparing || fields !== null;
  // While a connection starts or waits on its sign-in, a window shows only its progress.
  const showConnecting = useCalmFlag(connecting, { delay: 400, minimum: 500 });
  const showPreparing = useCalmFlag(preparing, { minimum: 500 });
  const inProgress = (showConnecting || waiting) && fields === null;
  // Getting ready, then where to finish signing in, with the link when the browser blocked the tab.
  const signInProgress = (
    <ConnectProgress text={waiting ? note ?? `Finish signing in to ${name}.` : `Connecting to ${name}…`}>
      {waiting && signIn !== null && <SignInLink href={signIn} name={name} />}
    </ConnectProgress>
  );
  // Told before paint, so the window around this panel changes in the same frame and eases once.
  useLayoutEffect(() => onBusyChange?.(busy), [busy, onBusyChange]);
  // Ready again once an attempt ends without connecting, such as on a refusal or an error.
  const ready = !inProgress && !showPreparing && fields === null && !keyConnected && !googleConsent.open;
  useLayoutEffect(() => onReadyChange?.(ready), [ready, onReadyChange]);
  // The key form's buttons sit in the window's footer, so its submit names the form it sends.
  const keyFormId = useId();

  useEffect(() => {
    if (!waiting) return;
    let live = true;
    const timer = window.setInterval(() => {
      if (writing.current) return;
      const before = writes.current;
      void listConnections()
        .then(({ external: fresh, github: freshGitHub }) => {
          if (!live || writing.current || writes.current !== before) return;
          if (changingAccess && external.status === "ready" && external.isolation === "executor"
            && (activeOAuthConnectionState.current || activeGitHubConnectionState.current)) return;
          if (integration.slug === "github" && hasNewGitHubInstallation(github, freshGitHub)) {
            setWaiting(false);
            setNote(connectedNote);
            onGitHubChanged(freshGitHub);
            connectedExternalChanged(fresh);
            return;
          }
          const freshIntegration = fresh.status === "ready"
            ? fresh.integrations.find((row) => row.slug === integration.slug)
            : undefined;
          const found = freshIntegration === undefined ? 0 : usablePluginConnections(freshIntegration).length;
          if (found <= accounts) return;
          setWaiting(false);
          setNote(connectedNote);
          connectedExternalChanged(fresh);
        })
        .catch(() => undefined);
    }, POLL_INTERVAL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [accounts, connectedNote, connectedExternalChanged, github, integration.slug, onGitHubChanged, waiting]);

  useEffect(() => {
    if (integration.slug !== "github" || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("puffle-github-connect");
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const result = event.data;
      if (typeof result !== "object" || result === null) return;
      const { state, outcome, message } = result as { state?: unknown; outcome?: unknown; message?: unknown };
      if (state !== activeGitHubConnectionState.current || (outcome !== "connected" && outcome !== "failed")) return;
      activeGitHubConnectionState.current = null;
      setWaiting(false);
      setSignIn(null);
      if (outcome === "failed") {
        setFailure(
          typeof message === "string" && message.length > 0
            ? `${message} Your existing GitHub accounts are still connected.`
            : "GitHub access was not updated. Your existing GitHub accounts are still connected. Check the GitHub tab for the reason, then try again."
        );
        return;
      }
      void listConnections()
        .then(({ external: fresh, github: freshGitHub }) => {
          connectedExternalChanged(fresh);
          onGitHubChanged(freshGitHub);
          setNote("GitHub access was updated.");
        })
        .catch(() => setNote("GitHub is connected. Refresh the page if the new account does not appear."));
    };
    return () => channel.close();
  }, [connectedExternalChanged, integration.slug, onGitHubChanged]);

  useEffect(() => {
    if (integration.slug === "github" || !waiting || typeof BroadcastChannel === "undefined") return;
    const channel = new BroadcastChannel("puffle-oauth-connect");
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const result = event.data;
      if (typeof result !== "object" || result === null) return;
      const { integration: completedIntegration, outcome, state, message } = result as {
        integration?: unknown;
        outcome?: unknown;
        state?: unknown;
        message?: unknown;
      };
      if (completedIntegration !== integration.slug || (outcome !== "connected" && outcome !== "failed")) return;
      if (activeOAuthConnectionState.current && state !== activeOAuthConnectionState.current) return;
      activeOAuthConnectionState.current = null;
      setWaiting(false);
      setSignIn(null);
      if (outcome === "failed") {
        setFailure(
          typeof message === "string" && message.length > 0
            ? message
            : `${name} could not be connected. Check the sign-in tab for the reason, then try again.`
        );
        return;
      }
      void listConnections()
        .then(({ external: fresh }) => {
          connectedExternalChanged(fresh);
          setNote(connectedNote);
        })
        .catch(() => setNote(`${name} is connected. Refresh the page if the account does not update.`));
    };
    return () => channel.close();
  }, [connectedExternalChanged, connectedNote, integration.slug, name, waiting]);

  const removeConnection = async () => {
    if (removal === null || removing !== null) return;
    const key = `${removal.owner}:${removal.name}`;
    setRemoving(key);
    writing.current = true;
    setFailure(null);
    setNote(null);
    try {
      const fresh = await removePluginConnection(integration.slug, removal.name, removal.owner === "org" ? "org" : "user");
      setRemoval(null);
      setNote(`${accountName(removal)} was disconnected from ${name}.`);
      onExternalChanged(fresh);
      // GitHub accounts may be listed from GitHub's own summary, which the
      // removal does not return, so read it again for the row to go away.
      if (integration.slug === "github") {
        void listConnections({ fresh: true })
          .then(({ github: freshGitHub }) => onGitHubChanged(freshGitHub))
          .catch(() => setNote(`${accountName(removal)} was disconnected from ${name}. Refresh the page if it still shows.`));
      }
    } catch (cause) {
      setRemoval(null);
      setFailure(cause instanceof ApiError ? cause.message : `That ${name} account could not be disconnected.`);
    } finally {
      writes.current += 1;
      writing.current = false;
      setRemoving(null);
    }
  };

  /**
   * The sign-in opens in its own tab, so this page stays where the person was
   * and is the thing that tells them it worked. Nothing tells it when that tab
   * is finished, so it asks until the account shows up, which is also what makes
   * that account's rules appear without a reload.
   */
  const connect = () => googleConsent.request(() => { void startConnection(); });
  const starting = useRef(false);
  const startConnection = async () => {
    if (!canStartConnection || starting.current) return;
    starting.current = true;
    const updatingGitHubAccess = integration.slug === "github" && github !== null && !addingGitHubAccount;
    setConnecting(true);
    // What the window shows stays until the answer replaces it, so a quick answer is one change, not two.
    const clearShown = () => {
      setFailure(null);
      setNote(null);
      setFields(null);
      setCredentialKind("key");
      setSignIn(null);
      setUnsupported(false);
    };
    try {
      const started = await connectPlugin(
        integration.slug,
        connectionScope,
        integration.slug === "github"
          ? targetConnection?.github === undefined
            ? undefined
            : `github-${targetConnection.github.installationId}`
          : changingAccess
            ? undefined
            : targetConnection?.name
      );
      // Closed while the server was answering: stop here, no sign-in, no redirect.
      if (closed.current) return;
      clearShown();
      if (started.connect.status === "sign_in") {
        if (integration.slug === "github") {
          activeGitHubConnectionState.current = started.connect.connectionState ?? githubConnectionState(started.connect.url);
        }
        if (integration.slug !== "github") activeOAuthConnectionState.current = started.connect.connectionState ?? null;
        const tab = openSignIn(started.connect.url);
        setSignIn(tab === null ? started.connect.url : null);
        setNote(
          integration.slug === "github" && updatingGitHubAccess
            ? `${tab === null ? "Open GitHub below, then add" : "In the GitHub tab, add"} an account or click Configure to change its repositories. Don't uninstall the app.`
            : tab === null
              ? `Sign in to ${name} using the link below.`
              : `Finish signing in to ${name} in the new tab.`
        );
        setWaiting(true);
        return;
      }
      if (started.connect.status === "connected") {
        setNote(connectedNote);
        if (started.external !== undefined) connectedExternalChanged(started.external);
        return;
      }
      if (started.connect.status === "needs_key") {
        setCredentialKind("key");
        setFields(started.connect.fields);
        setTyped(Object.fromEntries(
          started.connect.fields.flatMap((field) =>
            field.defaultValue === undefined ? [] : [[field.name, field.defaultValue]]
          )
        ));
        return;
      }
      if (started.connect.status === "needs_oauth_app") {
        if (!canManage) {
          setNote(`A workspace admin needs to add the ${name} OAuth app before you can sign in.`);
          return;
        }
        setCredentialKind("oauth_app");
        setFields(started.connect.fields);
        setTyped(Object.fromEntries(
          started.connect.fields.flatMap((field) =>
            field.defaultValue === undefined ? [] : [[field.name, field.defaultValue]]
          )
        ));
        return;
      }
      setNote(external.status === "ready" && external.isolation === "executor"
        ? `Ask a workspace admin to set up ${name}, then connect your account here.`
        : `${name} does not offer a sign-in. Ask Puffle in a chat to connect it and it works out how.`);
      setUnsupported(true);
    } catch (cause) {
      clearShown();
      setFailure(cause instanceof ApiError ? cause.message : `${name} could not be connected.`);
    } finally {
      starting.current = false;
      setConnecting(false);
      setPreparing(false);
    }
  };

  // Ignore a setup response that arrives after the panel was closed.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  // Opening this panel from a "Connect" choice starts right away: no second button.
  const autoStarted = useRef(false);
  useEffect(() => {
    if (!autoStart || autoStarted.current) return;
    autoStarted.current = true;
    if (!canStartConnection) {
      setPreparing(false);
      return;
    }
    googleConsent.request(() => { void startConnection(); }, () => onClose?.());
    // Runs once, when the panel opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Sends what was typed and forgets it. The value goes to Puffle's own server,
   * which is the only thing that talks to where credentials are kept, so nothing
   * is pasted into a chat and nobody is sent to another product's form.
   */
  const saveKey = async () => {
    if (fields === null || connecting || !canStartConnection) return;
    setConnecting(true);
    setFailure(null);
    setNote(null);
    try {
      if (credentialKind === "oauth_app") {
        const saved = await savePluginOAuthApp(
          integration.slug,
          { clientId: typed.clientId ?? "", clientSecret: typed.clientSecret ?? "" },
          connectionScope,
          changingAccess ? undefined : targetConnection?.name
        );
        if (closed.current) return;
        setFields(null);
        setTyped({});
        if (saved.connect.status === "connected") {
          setNote(connectedNote);
          if (saved.external !== undefined) onExternalChanged(saved.external);
          if (changingAccess && saved.external !== undefined) onAccessChangeConnected?.(saved.external);
          else setKeyConnected(true);
        } else {
          activeOAuthConnectionState.current = saved.connect.connectionState ?? null;
          const tab = openSignIn(saved.connect.url);
          setSignIn(tab === null ? saved.connect.url : null);
          setNote(tab === null
            ? `Sign in to ${name} using the link below.`
            : `Finish signing in to ${name} in the new tab.`);
          setWaiting(true);
        }
        return;
      }
      const saved = await savePluginKey(
        integration.slug,
        typed,
        connectionScope,
        undefined,
        changingAccess ? undefined : targetConnection?.name
      );
      if (closed.current) return;
      setFields(null);
      setTyped({});
      setNote(changingAccess ? connectedNote
        : saved.account === null && saved.verification !== "unverified" ? connectedNote : savedKeyNote(name, saved.account, saved.verification));
      // The page's accounts refresh behind the window, which stays open on the result.
      onExternalChanged(saved.external);
      if (changingAccess) onAccessChangeConnected?.(saved.external);
      else setKeyConnected(true);
    } catch (cause) {
      // The refused value is dropped rather than left in the box: a key that was
      // not accepted is not worth sending again, and nothing of it stays in the
      // page for the next person at this screen to read.
      setTyped({});
      setFailure(cause instanceof ApiError ? cause.message : `That key was not accepted by ${name}.`);
    } finally {
      setConnecting(false);
    }
  };

  const showConnectionScope = !startNewAccount && targetConnection === undefined && !changingAccess
    && (integration.slug === "github" ? canManage : integration.slug === "slack" ? false : canManage && !connected);
  const complete = fields !== null && fields.every((field) => (typed[field.name] ?? "").trim().length > 0);
  const scopeSelect = showConnectionScope && (
    <div className="flex shrink-0 flex-col gap-2">
      <span className="text-chip text-puffle-muted">Choose access</span>
      <Select
        disabled={connecting || waiting}
        onValueChange={(value) => setConnectionScope(value as ConnectionScope)}
        value={connectionScope}
      >
        <SelectTrigger aria-label={`${name} connection scope`} className="h-[36px] w-full rounded-[8px] border border-border bg-background px-3 text-body text-puffle shadow-none transition-colors hover:bg-muted dark:border-[var(--puffle-border-subtle)] dark:bg-[var(--puffle-field)] dark:hover:bg-[var(--puffle-field)]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="w-[var(--radix-select-trigger-width)]">
          <SelectItem value="personal" disabled={!allowsAudience(integration.slug, "personal")}>Personal</SelectItem>
          <SelectItem value="workspace" disabled={hasWorkspaceAccount || !allowsAudience(integration.slug, "workspace")}>Organization</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
  // The same accounts the plugin page lists, so each one can be disconnected here too.
  const savedAccounts = integration.slug === "github"
    ? githubAccountConnections(github, executorIsolated(external), integration.connections)
    : integration.connections;
  const savedAccountRow = (connection: ExternalConnection) => {
    const key = `${connection.owner}:${connection.name}`;
    const usable = usablePluginConnection(integration, connection);
    const canRemove = connection.owner === "org" ? canManage : connection.member !== null;
    const installation = integration.slug === "github" ? connection.github ?? githubAccountFor(github, connection) : undefined;
    return (
      <AccountRow
        details={[connection.member === null ? "Organization" : "Personal",
          installation === undefined ? null : repositoryCountLabel(installation.repositoryCount)]}
        key={key}
        label={accountName(connection)}
        warning={usable ? null : "Needs reconnecting"}
      >
        {installation?.managementUrl && <ConfigureInGitHubLink href={installation.managementUrl} />}
        {canRemove && (
          <ActionButton
            aria-label={`Remove ${accountName(connection)} from ${name}`}
            className="hover:text-destructive dark:hover:text-destructive"
            disabled={removing !== null}
            onClick={() => setRemoval(connection)}
            size="xs"
            variant="text"
          >
            {removing === key ? "Disconnecting" : "Disconnect"}
          </ActionButton>
        )}
      </AccountRow>
    );
  };
  /** The saved accounts as one bordered list, each with its own actions. */
  const savedAccountsSection = (accounts: ExternalConnection[]) => (
    <div className="flex shrink-0 flex-col gap-2">
      <AccountList aria-label={`${name} saved accounts`} label="Accounts">{accounts.map(savedAccountRow)}</AccountList>
      {!canManage && accounts.some((connection) => connection.owner === "org") && (
        <span className="text-chip text-puffle-muted">Only an admin can disconnect accounts shared with everyone.</span>
      )}
    </div>
  );

  if (keyConnected) {
    return (
      <div className="flex flex-col">
        <ConnectionResult outcome="connected" name={name} />
        <ModalFooter>
          <ActionButton onClick={onClose} variant="primary">Done</ActionButton>
        </ModalFooter>
      </div>
    );
  }

  // Google's consent comes first, inside this same window: no second dialog.
  if (googleConsent.open) {
    return <div className="flex flex-1 flex-col overflow-y-auto py-1">{googleConsent.inline}</div>;
  }

  if (showPreparing) {
    return (
      <div className="flex flex-col">
        <ConnectProgress text={`Making a secure connection to ${name}…`} />
        <ModalFooter>
          <ActionButton onClick={onClose}>Cancel</ActionButton>
        </ModalFooter>
      </div>
    );
  }

  if (!connected || startNewAccount) {
    const connectLayout = variant === "connect";
    // The connect window shows its intro until there is something to say.
    const showIntro = connectLayout && !inProgress && note === null && signIn === null && fields === null
      && !workspaceAccountBlocked && !policyBlocked;
    return (
      <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
        <ModalErrorBanner
          error={failure ?? (external.status === "failed" ? external.message : null)}
          onDismiss={() => setFailure(null)}
        />
        <div className={connectLayout
          ? "flex min-h-0 flex-1 flex-col overflow-y-auto"
          : "contents"}>
        {showIntro ? intro : inProgress ? signInProgress : <>
        <div className={connectLayout && fields === null ? "flex shrink-0 flex-col gap-2 py-1" : "flex shrink-0 flex-col gap-5 py-1"}>
          {workspaceAccountBlocked && <div role="status" className="text-body text-puffle-muted">{name} is already connected for everyone in your workspace. Manage or disconnect that account before connecting another.</div>}
          {!workspaceAccountBlocked && policyBlocked && <div role="status" className="text-body text-puffle-muted">
            {connectionScope === "workspace"
              ? `${name} connects for each person, not for the whole workspace.`
              : allowsAudience(integration.slug, "personal")
                ? `${name} allows one account per person. Manage or disconnect yours before connecting another.`
                : `${name} connects once for the whole workspace. Ask a workspace admin to connect it.`}
          </div>}
          {!connectLayout && <div className="text-body text-puffle-muted">
            {startNewAccount
              ? `Connect ${/^[aeiou]/i.test(name) ? "an" : "a"} ${name} account ${connectionScope === "workspace" ? "for everyone in your workspace" : "just for you"}.`
              : (description ?? "").trim().length > 0 ? description
                // This block only shows while nothing usable is connected, so a
                // listed account of this person's, or a shared one they may
                // manage, is a stale one they can sign in to again.
                : integration.connections.some((connection) => connection.you || connection.member === null && canManage)
                  ? `The saved ${name} account needs reconnecting. Sign in again and Puffle can work in it.`
                  : `No ${name} account yet. Connect one and Puffle can work in it.`}
          </div>}
          {!startNewAccount && (integration.slug !== "github" || github === null) && integration.connections.length > 0
            && savedAccountsSection(integration.connections)}
          {(note !== null || signIn !== null) && (
            <div className="flex flex-col gap-1">
              {note !== null && <span className="text-body text-puffle">{note}</span>}
              {signIn !== null && <SignInLink href={signIn} name={name} />}
            </div>
          )}
        </div>

        <div className={connectLayout && fields === null ? "hidden" : "scroll-surface flex-1 min-h-0 overflow-y-auto flex flex-col gap-3"}>
          {scopeSelect}

          {fields !== null && (
            <form
              aria-label={`Connect ${name}`}
              className="flex flex-col gap-4"
              id={keyFormId}
              onSubmit={(event) => {
                event.preventDefault();
                void saveKey();
              }}
            >
              <CredentialSetupGuide
                integration={integration.slug}
                kind={credentialKind === "oauth_app" ? "oauth_app" : "key"}
                name={name}
                redirectUrl={browserOrigin === "" ? undefined : `${browserOrigin}/api/connections/oauth/callback`}
              />
              {credentialKind === "key" && integration.slug === "langfuse" && (
                <span className="text-body text-puffle-muted">
                  Self-hosted Langfuse uses a custom address. Ask Puffle in chat to connect that address instead.
                </span>
              )}
              <div className="flex flex-col gap-3">
                {fields.map((field) => (
                  <label className="flex flex-col gap-1.5" key={field.name}>
                    <span className="text-action text-puffle">{credentialFieldLabel(field.label)}</span>
                    {field.options === undefined ? (
                      <input
                        autoComplete="off"
                        className="field-input mono placeholder:font-sans"
                        name={field.name}
                        onChange={(event) => setTyped((was) => ({ ...was, [field.name]: event.target.value }))}
                        placeholder={credentialFieldPlaceholder(field.label)}
                        spellCheck={false}
                        type={field.secret === false ? "text" : "password"}
                        value={typed[field.name] ?? ""}
                      />
                    ) : (
                      <select
                        className="field-input"
                        name={field.name}
                        onChange={(event) => setTyped((was) => ({ ...was, [field.name]: event.target.value }))}
                        value={typed[field.name] ?? field.defaultValue ?? ""}
                      >
                        {field.options.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    )}
                  </label>
                ))}
              </div>
              <ModalFooter>
                <ActionButton
                  onClick={() => {
                    setFields(null);
                    setTyped({});
                  }}
                >
                  Cancel
                </ActionButton>
                <ActionButton
                  disabled={connecting || !complete || !canStartConnection}
                  form={keyFormId}
                  type="submit"
                  variant="primary"
                >
                  {connecting ? "Connecting" : `Connect ${name}`}
                </ActionButton>
              </ModalFooter>
            </form>
          )}
        </div>
        </>}
        </div>

        {fields === null && connectLayout && (
          <ModalFooter>
            <ActionButton onClick={onClose}>Cancel</ActionButton>
            {/* While it connects, the card above says so; the only thing left to do is cancel. */}
            {!inProgress && (
              <ActionButton variant="primary" disabled={!canStartConnection} onClick={() => void connect()}>
                {`Connect ${name}`}
              </ActionButton>
            )}
          </ModalFooter>
        )}
        {fields === null && !connectLayout && changingAccess && !inProgress && (
          <span className="shrink-0 text-chip text-puffle-muted">Puffle removes the previous account once the new one is connected.</span>
        )}
        {fields === null && !connectLayout && (
          <ModalFooter>
            <ActionButton onClick={onClose}>Cancel</ActionButton>
            {!inProgress && (
              <ActionButton variant="primary" disabled={!canStartConnection} onClick={() => void connect()}>
                {changingAccess ? "Update access" : `Connect ${name}`}
              </ActionButton>
            )}
          </ModalFooter>
        )}
        {removal !== null && (
          <ConfirmDialog
            busy={removing !== null}
            busyLabel="Disconnecting"
            confirmLabel="Disconnect"
            onCancel={() => setRemoval(null)}
            onConfirm={() => void removeConnection()}
            title={`Disconnect ${accountName(removal)}?`}
          >
            <p>Puffle will no longer be able to use this account in this workspace.</p>
            <p>You can also remove Puffle&apos;s access in {name}&apos;s own settings.</p>
          </ConfirmDialog>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      <ModalErrorBanner
        error={failure ?? (external.status === "failed" ? external.message : null)}
        onDismiss={() => setFailure(null)}
      />

      <div className="flex min-h-0 flex-1 flex-col gap-5 py-1">
        {inProgress && activeTab === "accounts" ? signInProgress : <>
        {(description ?? "").trim().length > 0 && <div className="text-body text-puffle-muted">{description}</div>}
        {inProgress ? signInProgress : (note !== null || signIn !== null) && (
          <div className="flex shrink-0 min-w-0 flex-col gap-1" role="status">
            {note !== null && <span className="text-body text-puffle">{note}</span>}
            {signIn !== null && <SignInLink href={signIn} name={name} />}
          </div>
        )}
        {scopeSelect}

        {activeTab === "accounts" ? (
          <div className="scroll-surface flex min-h-0 flex-1 flex-col overflow-y-auto">
            {savedAccountsSection(savedAccounts)}
          </div>
        ) : (
          <PluginPermissions className="scroll-surface flex-1 min-h-0 overflow-y-auto overflow-x-hidden pr-1"
            integration={integration} external={external} github={github} canManage={canManage}
            onExternalChanged={onExternalChanged} onError={setFailure} writeGuard={{ writing, writes }} />
        )}
        </>}

        {fields !== null && (
          <form
            aria-label={`Connect ${name}`}
            className="flex shrink-0 flex-col gap-3"
            id={keyFormId}
            onSubmit={(event) => {
              event.preventDefault();
              void saveKey();
            }}
          >
            <span className="text-body text-puffle-muted">{name} uses a key instead of a sign-in.</span>
            {fields.map((field) => (
              <label className="flex flex-col gap-1.5" key={field.name}>
                <span className="text-action text-puffle">{field.label}</span>
                <input
                  autoComplete="off"
                  className="field-input mono"
                  name={field.name}
                  onChange={(event) => setTyped((was) => ({ ...was, [field.name]: event.target.value }))}
                  type="password"
                  value={typed[field.name] ?? ""}
                />
              </label>
            ))}
            <ModalFooter>
              <ActionButton
                onClick={() => {
                  setFields(null);
                  setTyped({});
                }}
              >
                Cancel
              </ActionButton>
              <ActionButton
                disabled={connecting || !complete || !canStartConnection}
                form={keyFormId}
                type="submit"
                variant="primary"
              >
                {connecting ? "Connecting" : changingAccess ? "Update access" : `Connect ${name}`}
              </ActionButton>
            </ModalFooter>
          </form>
        )}

        {fields === null && changingAccess && !inProgress && (
          <span className="shrink-0 text-chip text-puffle-muted">Puffle removes the previous account once the new one is connected.</span>
        )}
        {fields === null && addingPersonalSlackAccount && !inProgress && (
          <span className="shrink-0 text-chip text-puffle-muted">Slack search uses your own account and reads public channels only.</span>
        )}
      </div>

      {fields === null && (
        <ModalFooter>
          <ActionButton onClick={onClose}>Close</ActionButton>
          {canStartConnection && !inProgress && (
            <ActionButton
              aria-label={
                changingAccess
                  ? `Update ${name} access`
                  : addingGitHubAccount
                    ? "Add GitHub account"
                    : addingPersonalSlackAccount
                      ? "Connect Slack just for me"
                    : `Reconnect ${name}`
              }
              onClick={() => void connect()}
              variant="primary"
            >
              {changingAccess
                ? "Update access"
                : addingGitHubAccount
                  ? "Add account"
                  : addingPersonalSlackAccount
                    ? "Connect just for me"
                    : "Reconnect"}
            </ActionButton>
          )}
        </ModalFooter>
      )}
      {removal !== null && (
        <ConfirmDialog
          busy={removing !== null}
          busyLabel="Disconnecting"
          confirmLabel="Disconnect"
          onCancel={() => setRemoval(null)}
          onConfirm={() => void removeConnection()}
          title={`Disconnect ${accountName(removal)}?`}
        >
          <p>Puffle will no longer be able to use this account in this workspace.</p>
          <p>You can also remove Puffle&apos;s access in {name}&apos;s own settings.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

interface PluginPermissionsProps {
  integration: ExternalIntegration;
  external: ExternalInventory;
  github: GitHubConnectionSummary | null;
  canManage: boolean;
  onExternalChanged: (external: ExternalInventory) => void;
  onError: (error: string | null) => void;
  /**
   * Rule writes in flight, shared with a sign-in check beside this list: that
   * check reads the whole set of rules, so it must not read across a write.
   */
  writeGuard?: { writing: MutableRefObject<boolean>; writes: MutableRefObject<number> };
  /** "card" folds the actions under a header row and shows each one's description. */
  variant?: "panel" | "card";
  className?: string;
}

/**
 * What Puffle may do with one plugin: each action and whether it always runs,
 * asks first, or never runs, for your accounts or for everyone.
 */
export function PluginPermissions({
  integration,
  external,
  github,
  canManage,
  onExternalChanged,
  onError,
  writeGuard: sharedGuard,
  variant = "panel",
  className
}: PluginPermissionsProps) {
  const card = variant === "card";
  // The card opens folded to its one-line summary; its actions are a click away.
  const [expanded, setExpanded] = useState(false);
  const ownWriting = useRef(false);
  const ownWrites = useRef(0);
  const writeGuard = sharedGuard ?? { writing: ownWriting, writes: ownWrites };
  const name = integration.label ?? integration.slug;
  const usableConnections = usablePluginConnections(integration);
  const personalConnections = usableConnections.filter((connection) => connection.member !== null);
  const workspaceConnections = usableConnections.filter((connection) => connection.member === null);
  const connected = usableConnections.length > 0 || (integration.slug === "github" && github !== null);
  /** Picks shown on their row before Executor answers, keyed by rule. */
  const [pendingRules, setPendingRules] = useState<Record<string, RuleChoice>>({});
  /** The rule that just saved, shown with a brief check. A fresh object restarts the timer. */
  const [savedRule, setSavedRule] = useState<{ id: string } | null>(null);
  const ruleQueue = useRef<{ rule: ToolRuleRow; scope: ConnectionScope; choice: RuleChoice }[]>([]);
  const draining = useRef(false);
  const hasBothPermissionScopes = personalConnections.length > 0 && workspaceConnections.length > 0;
  const [permissionScope, setPermissionScope] = useState<ConnectionScope>(
    personalConnections.length > 0 ? "personal" : "workspace"
  );
  const inventoryTools = integration.tools ?? [];
  // A revisit shows the actions it read last time while it checks them again.
  // A plugin with no usable account has nothing to check, so it shows none.
  const [liveTools, setLiveTools] = useState(() => inventoryTools.length > 0 || !connected
    ? inventoryTools
    : peekQuery<NonNullable<ExternalIntegration["tools"]>>(["connections", "tools", integration.slug]) ?? inventoryTools);
  const [toolsLoading, setToolsLoading] = useState(connected && liveTools.length === 0);
  const [toolsLoaded, setToolsLoaded] = useState(inventoryTools.length > 0);
  const showingTools = liveTools.length > 0;
  const guardWriting = writeGuard.writing;
  const guardWrites = writeGuard.writes;
  const [toolsFailed, setToolsFailed] = useState(false);
  const [showAllRules, setShowAllRules] = useState(false);
  const [ruleQuery, setRuleQuery] = useState("");
  const permissionInventory: ExternalInventory = external.status === "ready"
    ? {
      ...external,
      integrations: external.integrations.map((candidate) =>
        candidate.slug === integration.slug ? { ...candidate, tools: liveTools } : candidate
      )
    }
    : external;
  const rules = pluginToolRules(permissionInventory, integration.slug, permissionScope);
  const shownRules = visibleToolRules(rules, ruleQuery);
  // A search shows every match; only the unfiltered list folds behind View more.
  const foldRules = !card && ruleQuery.trim() === "" && !showAllRules && shownRules.length > 4;
  const canChangePermissions = permissionScope === "personal" ? personalConnections.length > 0 : canManage;
  const interactiveApprovals = external.status === "ready" && external.approvalMode === "interactive";
  // One short line: who the rules cover, plus the one limit that matters most.
  const permissionsHint = [
    permissionScope === "personal" ? "Applies to your accounts, on top of workspace rules." : "Applies to everyone in the workspace.",
    !canChangePermissions
      ? "Only admins can change these."
      : permissionScope === "personal" && !executorIsolated(external)
        ? "Always run needs an admin upgrade."
        : !interactiveApprovals && rules.some((rule) => rule.choice === "ask")
          ? "Actions that require confirmation won't run."
          : null
  ].filter((part) => part !== null).join(" ");

  useEffect(() => {
    if (savedRule === null) return;
    const timer = setTimeout(() => setSavedRule(null), 1500);
    return () => clearTimeout(timer);
  }, [savedRule]);

  useEffect(() => {
    if (!connected || toolsLoaded) return;
    let live = true;
    const quiet = showingTools;
    const before = guardWrites.current;
    if (!quiet) setToolsLoading(true);
    setToolsFailed(false);
    void listPluginTools(integration.slug)
      .then((tools) => {
        if (!live) return;
        if (!quiet || (!guardWriting.current && guardWrites.current === before)) setLiveTools(Array.isArray(tools) ? tools : []);
        setToolsLoaded(true);
        setToolsLoading(false);
      })
      .catch(() => {
        if (!live) return;
        // A failed check never leaves the earlier actions standing as if
        // confirmed. A rule saved meanwhile returned the current list, so that stays.
        const superseded = quiet && (guardWriting.current || guardWrites.current !== before);
        if (!superseded) {
          if (quiet) setLiveTools([]);
          setToolsFailed(true);
        }
        setToolsLoaded(true);
        setToolsLoading(false);
      });
    return () => {
      live = false;
    };
  }, [connected, integration.slug, toolsLoaded, showingTools, guardWriting, guardWrites]);

  // A reconnect or a new account can change the actions and their saved choices, so the list
  // reloads quietly, keeping what it shows until the answer, and never over a newer rule write.
  // Reconnecting may retain the same owner/name and omit tools from the inventory.
  // New inventory arrays still mean the catalog must be read again. Local UI
  // renders retain these references and do not start another request.
  const shownInventory = useRef({ connections: integration.connections, tools: integration.tools });
  useEffect(() => {
    if (shownInventory.current.connections === integration.connections && shownInventory.current.tools === integration.tools) return;
    shownInventory.current = { connections: integration.connections, tools: integration.tools };
    // The first load, when there were no actions yet, is the effect above.
    if (!connected || !toolsLoaded) return;
    let live = true;
    const before = guardWrites.current;
    void listPluginTools(integration.slug)
      .then((tools) => {
        if (!live || guardWriting.current || guardWrites.current !== before) return;
        setLiveTools(tools);
        setToolsLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [connected, integration.connections, integration.tools, integration.slug, guardWriting, guardWrites, toolsLoaded]);

  useEffect(() => {
    if (permissionScope === "personal" && personalConnections.length === 0 && workspaceConnections.length > 0) {
      setPermissionScope("workspace");
    } else if (permissionScope === "workspace" && workspaceConnections.length === 0 && personalConnections.length > 0) {
      setPermissionScope("personal");
    }
  }, [permissionScope, personalConnections.length, workspaceConnections.length]);

  /**
   * One write at a time. Each answer is a whole picture of the rules, so two
   * writes in flight together can land in the wrong order and leave this page
   * showing a value the rules no longer hold. Picks made meanwhile wait in a
   * queue and show on their row at once, so no control is ever locked.
   */
  const choose = (rule: ToolRuleRow, choice: RuleChoice) => {
    if (choice === (pendingRules[rule.id] ?? rule.choice)) return;
    onError(null);
    setPendingRules((was) => ({ ...was, [rule.id]: choice }));
    ruleQueue.current = [
      ...ruleQueue.current.filter((queued) => queued.rule.id !== rule.id),
      { rule, scope: permissionScope, choice }
    ];
    void drainRules();
  };

  const drainRules = async () => {
    if (draining.current) return;
    draining.current = true;
    try {
      for (let next = ruleQueue.current.shift(); next !== undefined; next = ruleQueue.current.shift()) {
        const { rule, scope, choice } = next;
        let saved = false;
        writeGuard.writing.current = true;
        const savedUnder = queryCacheEpoch();
        try {
          const answer = await savePluginRule(integration.slug, rule.tool, scope, choice);
          setLiveTools(answer.tools);
          writeQuery(["connections", "tools", integration.slug], answer.tools, { persist: true, epoch: savedUnder });
          onExternalChanged(answer.external);
          saved = true;
        } catch (cause) {
          onError(cause instanceof ApiError ? cause.message : "that rule could not be changed.");
        } finally {
          writeGuard.writes.current += 1;
          writeGuard.writing.current = false;
        }
        // A newer pick for the same row is still queued and keeps showing.
        if (ruleQueue.current.some((queued) => queued.rule.id === rule.id)) continue;
        setPendingRules(({ [rule.id]: _done, ...rest }) => rest);
        if (saved) setSavedRule({ id: rule.id });
      }
    } finally {
      draining.current = false;
    }
  };

  const scopeSelect = hasBothPermissionScopes && (
    <Select
      onValueChange={(value) => {
        setPermissionScope(value as ConnectionScope);
      }}
      value={permissionScope}
    >
      <SelectTrigger aria-label={`${name} permission scope`} className="!h-[34px] w-auto">
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="end">
        {personalConnections.length > 0 && <SelectItem value="personal" disabled={!allowsAudience(integration.slug, "personal")}>Just me</SelectItem>}
        {workspaceConnections.length > 0 && <SelectItem value="workspace">Everyone</SelectItem>}
      </SelectContent>
    </Select>
  );
  const emptyText = toolsFailed
    ? "This app's actions could not be loaded. Close this window and try again."
    : connected && liveTools.length === 0
      ? "This app has not shared its actions yet. Close this window and try again once it finishes connecting."
      : connected
        ? permissionScope === "personal"
          ? "Connect your own account to manage its permissions."
          : "A workspace admin can connect an account for everyone and manage it here."
        : "Connect an account and the things Puffle can do show up here.";
  const ruleSelect = (rule: ToolRuleRow) => {
    const pending = pendingRules[rule.id];
    return (
      <Select
        disabled={!canChangePermissions}
        onValueChange={(value) => choose(rule, value as RuleChoice)}
        value={pending ?? rule.choice}
      >
        <SelectTrigger aria-busy={pending !== undefined} aria-label={`${name} ${rule.tool}`} className="w-full min-w-0 overflow-hidden">
          <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
            <SelectValue className="min-w-0 truncate" />
            <RuleSaveStatus saved={savedRule?.id === rule.id} saving={pending !== undefined} />
          </span>
        </SelectTrigger>
        <SelectContent align="end">
          {rule.choice === "mixed" && (
            <SelectItem disabled value="mixed">Different by account</SelectItem>
          )}
          {(rule.choice === "ask" || interactiveApprovals) && (
            <SelectItem disabled={!interactiveApprovals} value="ask">{RULE_LABELS.ask}</SelectItem>
          )}
          {["always", "never"].map((choice) => (
            <SelectItem key={choice} value={choice} disabled={choice === "always" && permissionScope === "personal" && !executorIsolated(external)}>
              {RULE_LABELS[choice as RuleChoice]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  };
  const searchBar = rules.length > 4 && (
    <SearchBar
      aria-label={`Search ${name} permissions`}
      maxLength={120}
      onChange={(event) => setRuleQuery(event.target.value)}
      text="Search actions"
      type="search"
      value={ruleQuery}
    />
  );

  if (card) {
    return (
      <div className={`overflow-hidden rounded-[12px] border border-[var(--puffle-border)] ${className ?? ""}`}>
        <button
          aria-expanded={expanded}
          aria-label={`${name} permissions`}
          className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[var(--puffle-page)]"
          onClick={() => setExpanded((was) => !was)}
          type="button"
        >
          <ShieldCheckIcon aria-hidden className="size-4 shrink-0 text-puffle-muted" />
          <span className="min-w-0 flex-1">
            <span className="block text-item-title text-puffle">{name}</span>
            <span className="block text-chip text-puffle-muted">
              {toolsLoading ? "Loading actions" : `${rules.length} ${rules.length === 1 ? "action" : "actions"}`}
            </span>
          </span>
          <ChevronDownIcon aria-hidden className={`size-4 shrink-0 text-puffle-muted transition-transform ${expanded ? "" : "-rotate-90"}`} />
        </button>
        <Collapse open={expanded}>
          <div className="border-t border-[var(--puffle-border)]">
            {toolsLoading ? (
              <div className="flex items-center justify-center gap-2 py-8 text-chip text-puffle-muted">
                <LoaderIcon aria-hidden className="size-4 animate-spin" />
                Loading tools...
              </div>
            ) : rules.length === 0 ? (
              <p className="px-4 py-3 text-body text-puffle-muted">{emptyText}</p>
            ) : (
              <>
                {/* One toolbar line: the search takes the room, whose rules sits beside it. */}
                <div className="flex items-center gap-2.5 px-4 pb-1 pt-3">
                  {searchBar && <div className="min-w-0 flex-1">{searchBar}</div>}
                  {scopeSelect && <div className="ml-auto shrink-0">{scopeSelect}</div>}
                </div>
                {shownRules.length === 0 && <p className="px-4 py-3 text-body text-puffle-muted">No actions match that search.</p>}
                {/* Each action shows its name only; what it does sits behind an info mark
                    that appears on the row's hover and opens on its own. */}
                <TooltipProvider delayDuration={300}>
                  <ul className="max-h-[440px] overflow-y-auto overflow-x-hidden">
                    {shownRules.map((rule) => (
                      <li className="group/rule-row flex items-center justify-between gap-4 px-4 py-2" key={rule.id}>
                        <div className="flex min-w-0 flex-1 items-center gap-1.5">
                          <span className="truncate text-body text-puffle">{rule.label}</span>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <button
                                aria-label={`What ${rule.label} does`}
                                className="flex shrink-0 cursor-help items-center text-puffle-muted opacity-0 transition-opacity hover:text-puffle focus-visible:opacity-100 focus-visible:outline-none group-hover/rule-row:opacity-100"
                                type="button"
                              >
                                <InfoIcon aria-hidden className="size-3.5" />
                              </button>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs text-caption" side="top" sideOffset={4}>
                              {`${rule.description ?? rule.tool}${rule.configured ? "" : " (default)"}`}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                        <div className="w-[220px] shrink-0">{ruleSelect(rule)}</div>
                      </li>
                    ))}
                  </ul>
                </TooltipProvider>
              </>
            )}
          </div>
        </Collapse>
      </div>
    );
  }

  return (
    <div className={`flex flex-col gap-2 relative ${className ?? ""}`}>
      {toolsLoading ? (
        <div className="flex flex-col items-center justify-center py-10 gap-2.5 text-neutral-500 dark:text-neutral-400 select-none animate-in fade-in-0 duration-150">
          <LoaderIcon className="size-5 animate-spin text-neutral-400 dark:text-neutral-300" />
          <span className="text-chip text-neutral-500 dark:text-neutral-400">Loading tools...</span>
        </div>
      ) : (
        <section className="market-section !mb-0 relative">
          <div className="market-row sticky top-0 bg-[var(--surface)] z-10 py-1.5 -mt-1 pt-1 mb-2">
            <h2 className="market-section-title !border-b-0 !pb-0 !mb-0">Permissions</h2>
            {scopeSelect}
          </div>
          {rules.length > 0 && <p className="market-text !mb-2">{permissionsHint}</p>}
          {rules.length === 0 ? (
            <p className="market-empty">{emptyText}</p>
          ) : (
            <>
              {searchBar && <div className="mb-2">{searchBar}</div>}
              {shownRules.length === 0 && <p className="market-empty">No actions match that search.</p>}
              <TooltipProvider delayDuration={500}>
                <div className="flex flex-col gap-1.5">
                  {(foldRules ? shownRules.slice(0, Math.ceil(shownRules.length / 2)) : shownRules).map((rule) => {
                    const detailText = `${rule.description ?? rule.tool}${rule.configured ? "" : " (default)"}`;
                    return (
                      <div className="group/rule-row flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-0.5 min-w-0" key={rule.id}>
                        <div className="flex items-center gap-1.5 min-w-[120px] flex-1 pr-2">
                          <span className="text-body text-neutral-800 dark:text-[color:var(--puffle-text-soft)] truncate">
                            {rule.label}
                          </span>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span className="shrink-0 opacity-0 group-hover/rule-row:opacity-100 transition-opacity cursor-help flex items-center">
                                <InfoIcon className="size-3 text-neutral-400 hover:text-neutral-600 dark:text-[color:var(--puffle-text-muted)] dark:hover:text-[color:var(--puffle-text-muted)] transition-colors" />
                              </span>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs text-caption bg-popover border-neutral-200 dark:border-[var(--puffle-border)] text-neutral-800 dark:text-[color:var(--puffle-text)] p-2" side="bottom" sideOffset={4}>
                              {detailText}
                            </TooltipContent>
                          </Tooltip>
                        </div>
                        <div className="shrink-0 w-[220px] max-w-full flex justify-end">{ruleSelect(rule)}</div>
                      </div>
                    );
                  })}
                </div>
              </TooltipProvider>
              {ruleQuery.trim() === "" && rules.length > 4 && (
                <button
                  className="flex items-center justify-center w-full py-2 px-3 text-action text-neutral-600 hover:text-neutral-900 hover:bg-muted dark:text-[color:var(--puffle-text-muted)] dark:hover:text-white border border-neutral-200 dark:border-[var(--puffle-border)] rounded-lg transition-colors cursor-pointer mt-1.5 select-none"
                  onClick={() => setShowAllRules((prev) => !prev)}
                  type="button"
                >
                  {showAllRules
                    ? "Show fewer options"
                    : `View more (${rules.length - Math.ceil(rules.length / 2)} more)`}
                </button>
              )}
            </>
          )}
        </section>
      )}
    </div>
  );
}

/** An account name suitable for people, never executor's opaque key. */
export function accountName(connection: ExternalConnection, includePersonal = true): string {
  const label = providerAccountLabel(connection);
  // Provider display names may be long usernames. Only the internal connection
  // key needs the opaque-name fallback.
  if (label) return connection.member !== null && includePersonal ? `${label} (yours)` : label;
  const value = connection.name;
  const normalized = value.trim().toLowerCase();
  if (normalized === "primary") return "Primary account";
  if (/^(?:user_[a-z0-9_-]{8,}|[a-z0-9_-]{20,})$/iu.test(value)) {
    return connection.member === null ? "Account for everyone" : "Your account";
  }
  if (connection.member !== null) {
    return "Your account";
  }
  return value;
}

/** One account in a window's list: its name, then short facts and any warning, with its actions on the right. */
export function AccountRow({ label, details = [], warning, children }: {
  label: string;
  /** Short facts under the name, such as "Organization" and "6 repositories". */
  details?: (string | null | undefined)[];
  warning?: string | null;
  children?: ReactNode;
}) {
  const facts = details.filter((fact): fact is string => Boolean(fact));
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-body text-puffle">{label}</span>
        {(facts.length > 0 || warning) && (
          <div className="flex min-w-0 items-center gap-1.5 text-chip text-puffle-muted">
            {facts.map((fact, index) => (
              <span key={fact} className="contents">
                {index > 0 && <span aria-hidden>·</span>}
                <span className={index === 0 ? "shrink-0" : "truncate"}>{fact}</span>
              </span>
            ))}
            {warning && <>{facts.length > 0 && <span aria-hidden>·</span>}<span className={`shrink-0 ${warningText}`}>{warning}</span></>}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  );
}

/** A list of account rows under a small label, in one bordered box. */
export function AccountList({ label, children, ...props }: { label: string; children: ReactNode } & HTMLAttributes<HTMLElement>) {
  return (
    <section className="flex shrink-0 flex-col gap-2" {...props}>
      <span className="text-chip text-puffle-muted">{label}</span>
      <div className="divide-y divide-[var(--puffle-border)] overflow-hidden rounded-[12px] border border-[var(--puffle-border)]">
        {children}
      </div>
    </section>
  );
}

const linkClassName = "inline-flex w-fit cursor-pointer items-center gap-1 text-[var(--doc-link)] underline decoration-current/35 underline-offset-2 hover:decoration-current";

/** The provider's sign-in, for when the browser blocked its window. */
function SignInLink({ href, name }: { href: string; name: string }) {
  return (
    <a className={`${linkClassName} text-body`} href={href} rel="noopener noreferrer" target="_blank">
      Open the {name} sign-in
      <ExternalLinkIcon aria-hidden className="size-3.5" />
    </a>
  );
}

function ConfigureInGitHubLink({ href }: { href: string }) {
  return (
    <Hint label="Configure in GitHub" hoverOnly>
      <a aria-label="Configure in GitHub" className={iconActionClassName} href={href} rel="noopener noreferrer" target="_blank">
        <ExternalLinkIcon aria-hidden />
      </a>
    </Hint>
  );
}

function repositoryCountLabel(count: number): string {
  return `${count} ${count === 1 ? "repository" : "repositories"}`;
}

interface MarketRowProps {
  name: string;
  description?: string;
  connection?: ExternalConnection;
  permissionSummary?: string;
  mark: ReactNode;
  brand: boolean;
  state: ConnectionState;
  badge?: string;
  badgeTone?: "danger";
  action: string;
  onAct?: () => void;
  onOpen: () => void;
  onSettings?: () => void;
  onToolPermissions?: () => void;
  onManageAccess?: () => void;
  onReauthorize?: () => void;
  onDisconnect?: () => void;
  disconnectLabel?: string;
  showMenuWhenDisconnected?: boolean;
  providerCard?: boolean;
}

/**
 * One catalogue row. The whole strip is the control, so a reader who aims at
 * the name gets the same dialog as one who aims at the button on the right.
 */
function MarketRow({
  name,
  description,
  connection,
  permissionSummary,
  mark,
  brand,
  state,
  badge,
  badgeTone,
  action,
  onAct,
  onOpen,
  onSettings,
  onToolPermissions,
  onManageAccess,
  onReauthorize,
  onDisconnect,
  showMenuWhenDisconnected = false,
  disconnectLabel = "Disconnect",
  providerCard = false
}: MarketRowProps) {
  const descriptionId = useId();
  const describedBy = description !== undefined ? descriptionId : undefined;
  const hasMenu = Boolean(onSettings || onToolPermissions || onManageAccess || onReauthorize || onDisconnect);

  const menu = hasMenu ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Hint label={badge}>
          <button
            aria-haspopup="menu"
            aria-label={`More options for ${name}`}
            className="market-manage"
            type="button"
            onClick={(e) => e.stopPropagation()}
          >
            <EllipsisIcon />
          </button>
        </Hint>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onSettings && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onSettings();
            }}
          >
            <SettingsIcon />
            <span>Settings</span>
          </DropdownMenuItem>
        )}
        {onToolPermissions && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onToolPermissions();
            }}
          >
            <ShieldCheckIcon />
            <span>Permissions</span>
          </DropdownMenuItem>
        )}
        {onManageAccess && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onManageAccess();
            }}
          >
            <UsersIcon />
            <span>Manage access</span>
          </DropdownMenuItem>
        )}
        {onReauthorize && (
          <DropdownMenuItem
            onClick={(e) => {
              e.stopPropagation();
              onReauthorize();
            }}
          >
            <RefreshIcon />
            <span>Reconnect</span>
          </DropdownMenuItem>
        )}
        {onDisconnect && (
          <DropdownMenuItem
            variant="destructive"
            onClick={(e) => {
              e.stopPropagation();
              onDisconnect();
            }}
          >
            <UnplugIcon />
            <span>{disconnectLabel}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  return (
    <div className={`group/market-item market-item${state === "connected" ? " on" : ""}${providerCard ? " provider-card" : ""}`}>
      <div className="market-row">
        <button
          aria-describedby={describedBy}
          aria-haspopup="dialog"
          aria-label={state === "connected"
            ? providerCard ? `Open ${name} details` : `${action} ${name}`
            : undefined}
          className="market-open"
          onClick={onOpen}
          type="button"
        >
          <span className={`market-mark${brand ? " brand" : ""}`}>{mark}</span>
          <span className="market-copy">
            <span className="market-name">{name}</span>
            {connection !== undefined && (
              <span className="block text-caption text-muted-foreground">
                {accountName(connection, false)} · {connection.owner === "org" ? "Everyone" : "Just me"}
              </span>
            )}
          </span>
        </button>
        {/* The name and badge say it all on screen; the line stays for screen readers. */}
        {description !== undefined && <span className="sr-only" id={descriptionId}>{description}</span>}
        <div className="market-actions">
          {state === "not_connected" ? (
            <>
              <button
                aria-describedby={describedBy}
                aria-haspopup="dialog"
                aria-label={`${action} ${name}`}
                className="button small"
                onClick={onAct ?? onOpen}
                type="button"
              >
                {action}
              </button>
              {showMenuWhenDisconnected && <div className="market-menu">{menu}</div>}
            </>
          ) : (
            <>
              {providerCard && <span className="provider-status" data-tone={badgeTone}>{badge}</span>}
              {providerCard && (
                <button
                  aria-describedby={describedBy}
                  aria-haspopup="dialog"
                  aria-label={`${action} ${name}`}
                  className="button small"
                  onClick={onAct ?? onOpen}
                  type="button"
                >
                  {action}
                </button>
              )}
              {connection !== undefined && (
                <ConnectionOwnerBadge owner={connection.addedBy ?? null} />
              )}
              {permissionSummary !== undefined && (
                <button
                  aria-label={`Open ${name} permissions`}
                  className="market-permission"
                  onClick={(event) => {
                    event.stopPropagation();
                    onToolPermissions?.();
                  }}
                  type="button"
                >
                  {permissionSummary}
                </button>
              )}
              {menu !== null && (
                <div className="market-menu">
                  {menu}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function ConnectionOwnerBadge({
  owner
}: {
  owner: ExternalConnection["addedBy"] | null;
}) {
  if (owner === null || owner === undefined) {
    return (
      <OwnerAvatar
        ariaLabel="Connection owner was not recorded"
        className="market-user-badge owner unassigned"
        name="Unknown"
        title="Owner not recorded. Reconnect this account to assign one."
      />
    );
  }
  return <OwnerAvatar className="market-user-badge owner" name={owner.name} />;
}


export function ModelAccountItem({
  account,
  open,
  onOpen,
  onClose,
  onAccountChanged,
  onRefresh
}: {
  account: ModelAccount | null;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onAccountChanged: (account: ModelAccount) => void;
  onRefresh: (includeConnections?: boolean) => Promise<ModelAccount>;
}) {
  const [login, setLogin] = useState<PendingModelLogin | null>(null);
  const [loading, setLoading] = useState(false);
  // Asking OpenAI for a device code takes a moment; this covers that wait.
  const [starting, setStarting] = useState(false);
  const [pendingAction, setPendingAction] = useState<"cancel" | "retry" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const loadSequenceRef = useRef(new ModelAccountLoadSequence());
  const rosterId = useId();

  // Once a sign-in finishes, the window has done its job: it closes, so the
  // page shows the connected account and whatever comes next.
  const previousStatus = useRef(account?.status);
  useEffect(() => {
    const before = previousStatus.current;
    previousStatus.current = account?.status;
    if (open && before !== undefined && before !== "active" && account?.status === "active") onClose();
  }, [account?.status, onClose, open]);
  const loginInFlight = modelAccountLoginInFlight(account);
  const includeOrganizationConnections = open && !loginInFlight;
  const [refreshing, setRefreshing] = useState(false);
  // Each opening reads the roster afresh; until that read settles the list
  // waits in its own shape instead of popping in under the dialog's text.
  const [rosterSettled, setRosterSettled] = useState(false);
  useEffect(() => {
    if (!open) setRosterSettled(false);
  }, [open]);
  const organizationConnections = account?.connections ?? [];
  // Local development does not fetch usage and cannot use the device login flow.
  const ownUsageUnavailable = organizationConnections.some((connection) =>
    connection.you && !connection.usageAvailable && connection.planType !== "local"
  );
  const pendingLoginExpired = loginInFlight && account?.expiresAt !== undefined &&
    account?.expiresAt !== null && Date.parse(account.expiresAt) <= Date.now();
  const [, setExpirationTick] = useState(0);
  // The last failure is read back from the account on every load, so dismissing
  // it is remembered in this browser; a new sign-in attempt makes the next
  // failure news again.
  const [dismissedErrorCode, setDismissedErrorCode] = useState<string | null>(() => readDismissedCodexError());
  const dismissCodexError = useCallback((code: string | null) => {
    setDismissedErrorCode(code);
    writeDismissedCodexError(code);
  }, []);
  useEffect(() => {
    if (loginInFlight) dismissCodexError(null);
  }, [dismissCodexError, loginInFlight]);

  const stopPoll = useCallback(() => {
    if (pollRef.current !== null) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const load = useCallback(async () => {
    const request = loadSequenceRef.current.begin();
    setRefreshing(true);
    try {
      // The open dialog always wants the roster and a sign-in in flight never
      // does. Otherwise the page decides, so a read made while the dialog is
      // closed cannot swap the Models page's roster for an empty one.
      const next = await onRefresh(includeOrganizationConnections ? true : loginInFlight ? false : undefined);
      if (!loadSequenceRef.current.isCurrent(request)) return;
      if (modelAccountLoginInFlight(next)) {
        setLogin((current) => {
          const stored = resolvePendingModelLogin(getSessionStorage(window), current, next.pendingLoginId);
          if (stored !== null || next.pendingLoginId === null || !next.userCode || !next.verificationUri) return stored;
          const expiresAt = next.expiresAt === null || next.expiresAt === undefined
            ? Date.now() + 10 * 60 * 1000
            : new Date(next.expiresAt).getTime();
          return {
            loginId: next.pendingLoginId,
            userCode: next.userCode,
            verificationUri: next.verificationUri,
            expiresIn: Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)),
            interval: 2,
            expiresAt
          };
        });
      } else {
        clearPendingModelLogin(getSessionStorage(window));
        setLogin(null);
      }
      setError(null);
      if (!modelAccountLoginInFlight(next) && next.status !== "revoking") {
        stopPoll();
      }
      return next;
    } catch (cause) {
      if (!loadSequenceRef.current.isCurrent(request)) return;
      setError(messageFor(cause));
    } finally {
      if (loadSequenceRef.current.isCurrent(request)) {
        setRefreshing(false);
        if (includeOrganizationConnections) setRosterSettled(true);
      }
    }
  }, [includeOrganizationConnections, loginInFlight, onRefresh, stopPoll]);

  const startPoll = useCallback(() => {
    stopPoll();
    pollRef.current = setInterval(() => {
      void load();
    }, POLL_INTERVAL_MS);
  }, [load, stopPoll]);

  useEffect(() => {
    if (!loginInFlight || account?.expiresAt === undefined || account?.expiresAt === null) return;
    const remaining = Date.parse(account.expiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    const expirationTimer = setTimeout(() => {
      setExpirationTick((value) => value + 1);
    }, remaining);
    return () => clearTimeout(expirationTimer);
  }, [account?.expiresAt, loginInFlight]);

  useEffect(() => {
    void load();
    const shouldPoll = (loginInFlight && !pendingLoginExpired) || account?.status === "revoking";
    if (shouldPoll) startPoll();
    return stopPoll;
  }, [load, loginInFlight, pendingLoginExpired, startPoll, stopPoll, account?.status]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const errorParam = params.get("error");
    if (errorParam === null) return;
    const url = new URL(window.location.href);
    url.searchParams.delete("error");
    window.history.replaceState(null, "", url.toString());
    setError(errorMessageForCode(errorParam));
    void load();
  }, [load]);

  const handleConnect = useCallback(async (addAccount = false) => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setStarting(true);
    setError(null);
    try {
      const next = await connectModelAccount(addAccount);
      loadSequenceRef.current.invalidate();
      setLogin(savePendingModelLogin(getSessionStorage(window), next));
      onAccountChanged(pendingAccountFromLogin(next, addAccount ? account : null));
      startPoll();
    } catch (cause) {
      setError(messageFor(cause));
      await load();
    } finally {
      setLoading(false);
      setStarting(false);
    }
  }, [account, load, onAccountChanged, startPoll]);

  const handleReconnect = useCallback(async (accountKey?: string) => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setError(null);
    try {
      const next = await reconnectModelAccount(accountKey);
      loadSequenceRef.current.invalidate();
      setLogin(savePendingModelLogin(getSessionStorage(window), next));
      onAccountChanged(pendingAccountFromLogin(next, account));
      startPoll();
    } catch (cause) {
      setError(messageFor(cause));
      await load();
    } finally {
      setLoading(false);
    }
  }, [account, load, onAccountChanged, startPoll]);

  const handleDisconnect = useCallback(async (accountKey?: string) => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setError(null);
    try {
      await disconnectModelAccount(accountKey);
      clearPendingModelLogin(getSessionStorage(window));
      setLogin(null);
      startPoll();
      await load();
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setLoading(false);
    }
  }, [load, startPoll]);

  const handleCancelPending = useCallback(async () => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setPendingAction("cancel");
    setError(null);
    try {
      await cancelModelAccountConnect();
      clearPendingModelLogin(getSessionStorage(window));
      setLogin(null);
      stopPoll();
      await load();
    } catch (cause) {
      setError(messageFor(cause));
      await load();
    } finally {
      setLoading(false);
      setPendingAction(null);
    }
  }, [load, stopPoll]);

  const handleRetryPending = useCallback(async () => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setPendingAction("retry");
    setError(null);
    try {
      // A replacement runs beside a healthy generation, so retrying it must not
      // disconnect the credential the member is still using.
      const replacing = account?.status === "replacing";
      const currentAccount = account?.currentAccount ?? undefined;
      // An expired "Add another account" sign-in retries that new account,
      // never the account already serving chats.
      const pendingAccount = account?.pendingAccount ?? undefined;
      const addingAnother = pendingAccount !== undefined && pendingAccount !== currentAccount;
      if (!replacing && !addingAnother) await disconnectModelAccount(currentAccount);
      clearPendingModelLogin(getSessionStorage(window));
      setLogin(null);
      const next = addingAnother
        ? await reconnectModelAccount(pendingAccount)
        : replacing ? await reconnectModelAccount(currentAccount) : await connectModelAccount(currentAccount !== undefined && currentAccount !== "codex");
      loadSequenceRef.current.invalidate();
      setLogin(savePendingModelLogin(getSessionStorage(window), next));
      onAccountChanged(pendingAccountFromLogin(next, account));
      startPoll();
    } catch (cause) {
      setError(messageFor(cause));
      await load();
    } finally {
      setLoading(false);
      setPendingAction(null);
    }
  }, [account, load, onAccountChanged, startPoll]);

  const handleUseConnection = useCallback(async (principalId: string, accountKey: string) => {
    loadSequenceRef.current.invalidate();
    setLoading(true);
    setError(null);
    try {
      const next = await useModelAccountConnection(principalId, accountKey);
      loadSequenceRef.current.invalidate();
      onAccountChanged({
        ...next,
        selectedConnectionState: "available",
        connections: organizationConnections.map((connection) => ({
          ...connection,
          selected: connection.principalId === principalId && connection.account === accountKey
        }))
      });
      void load();
    } catch (cause) {
      await load();
      setError(messageFor(cause));
    } finally {
      setLoading(false);
    }
  }, [load, onAccountChanged, organizationConnections]);

  const status = account?.status ?? null;
  const localAccount = account?.planType === "local";
  const serviceTier = account?.serviceTier ?? "managed_pattystack";
  const presentation = modelAccountPresentation(account);
  const loginExpired = pendingLoginExpired;
  // A failed replacement keeps the earlier credential working, so its error is
  // history, not something the owner has to act on.
  const failureReason = loginInFlight || status === "active" ||
    (account?.lastErrorCode ?? null) === dismissedErrorCode
    ? null
    : modelAccountLoginFailureReason(account?.lastErrorCode ?? null);

  const ownAccountCanDisconnect = !localAccount && (status === "active" || status === "replacing");

  const state: ConnectionState = presentation.connected ? "connected" : "not_connected";
  const badgeTone = presentation.badge === "rate limited" ? "danger" as const : undefined;

  const waitingForCode = starting || (loginInFlight && login === null && !loginExpired);

  return (
    <>
      <MarketRow
        action={presentation.action}
        badge={presentation.badge}
        badgeTone={badgeTone}
        brand
        description={presentation.description}
        mark={<BrandTile brand="codex"><CodexMark /></BrandTile>}
        name="Codex"
        onOpen={onOpen}
        providerCard
        state={state}
      />
      {open && (
        <Modal
          badge={presentation.badge}
          badgeTone={badgeTone}
          brand
          mark={<BrandTile brand="codex"><CodexMark /></BrandTile>}
          onClose={onClose}
          title="Codex"
          error={error ?? failureReason}
          onDismissError={() => {
            if (error !== null) setError(null);
            else dismissCodexError(account?.lastErrorCode ?? null);
          }}
          footer={
            <footer className="confirm-actions shrink-0">
              <div className="flex items-center justify-between gap-3 w-full">
                {loginInFlight && (
                  <button className="button" disabled={loading} onClick={handleCancelPending} type="button">
                    {pendingAction === "cancel" ? "Cancelling..." : "Cancel"}
                  </button>
                )}
                <div className="flex items-center gap-3 ml-auto">
                  {(status === "unlinked" || status === "disconnected" || serviceTier === "managed_pattystack") &&
                    !localAccount &&
                    status !== "active" &&
                    status !== "revoking" &&
                    !loginInFlight && (
                      <button className="button primary" disabled={loading} onClick={() => void handleConnect()} type="button">
                        Use my Codex account
                      </button>
                    )}
                  {(status === "failed" || status === "timed_out") && !localAccount && !loginInFlight && (
                    <button className="button primary" disabled={loading} onClick={() => void handleConnect()} type="button">
                      Reconnect
                    </button>
                  )}
                  {/* A stalled replacement has no attempt left to finish, so it needs a way to start another one. */}
                  {(status === "reauthentication_required" || status === "rate_limited" || status === "replacing") &&
                    !localAccount &&
                    !loginInFlight &&
                    !ownUsageUnavailable &&
                    serviceTier !== "managed_pattystack" && (
                      <button className="button primary" disabled={loading} onClick={() => void handleReconnect(account?.currentAccount ?? undefined)} type="button">
                        Reconnect
                      </button>
                    )}
                  {ownAccountCanDisconnect && !loginInFlight && (
                    <button className="button" disabled={loading} onClick={() => void handleDisconnect(account?.currentAccount ?? undefined)} type="button">
                      Disconnect
                    </button>
                  )}
                  {status === "revoking" && <button className="button" disabled type="button">Disconnecting...</button>}
                  {/* An attempt still running can finish on its own, so restarting it is only offered once it expires. */}
                  {loginInFlight && loginExpired && (
                    <button className="button primary" disabled={loading} onClick={handleRetryPending} type="button">
                      {pendingAction === "retry" ? "Starting..." : "Try again"}
                    </button>
                  )}
                </div>
              </div>
            </footer>
          }
        >

          {localAccount && <p className="market-text">This local app uses the Codex account already signed in on this computer. Manage that sign-in in Codex; it cannot be disconnected or reconnected from Puffle.</p>}
          {waitingForCode && (
            <div className="flex flex-col items-center justify-center gap-2.5 py-6 text-puffle-muted select-none animate-in fade-in-0 duration-150">
              <LoaderIcon className="size-5 animate-spin" />
              <span className="text-body">Getting your sign-in link and code...</span>
            </div>
          )}
          {/* The roster already shows which account is in use and which are out. */}
          {status !== "active" && status !== "replacing" && !loginInFlight && !starting && organizationConnections.length === 0 && (
            <p className="market-text">{presentation.description}</p>
          )}

          {!loginInFlight && !starting && !rosterSettled && organizationConnections.length === 0 && <CodexRosterSkeleton />}

          {/* With nobody connected there is nothing to pick, and the footer
              already offers the one thing to do, so the list stays out of the way. */}
          {!loginInFlight && account !== null && organizationConnections.length > 0 && (
            <section aria-label="Codex accounts in your workspace" className="mt-3 flex min-w-0 flex-col gap-1">
              <div className="flex h-7 items-center justify-between gap-3 px-2">
                <span className="text-[12px] font-[510] text-muted-foreground">Workspace accounts</span>
                <div className="flex items-center gap-0.5">
                {!localAccount && (status === "active" || status === "replacing" || status === "rate_limited") && (
                  <Hint label="Add another account">
                    <button
                      aria-label="Add another account"
                      className="icon-button cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50"
                      disabled={loading || refreshing}
                      onClick={() => void handleConnect(true)}
                      type="button"
                    >
                      <PlusIcon aria-hidden="true" className="size-3.5" />
                    </button>
                  </Hint>
                )}
                <Hint label={refreshing ? "Refreshing..." : "Refresh"}>
                  <button
                    aria-busy={refreshing}
                    aria-label={refreshing ? "Refreshing..." : "Refresh"}
                    className="icon-button cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50"
                    disabled={loading || refreshing}
                    onClick={() => void load()}
                    type="button"
                  >
                    <RefreshIcon aria-hidden="true" className={`size-3.5${refreshing ? " animate-spin" : ""}`} />
                  </button>
                </Hint>
                </div>
              </div>
              <div className="flex min-w-0 flex-col gap-px">
                {organizationConnections.map((connection, index) => {
                  const ownerAccounts = organizationConnections.filter((other) => other.principalId === connection.principalId);
                  const slotName = connection.label ?? (ownerAccounts.length > 1 ? `account ${ownerAccounts.indexOf(connection) + 1}` : null);
                  const name = `${connection.name}${connection.you ? " (you)" : ""}${slotName === null ? "" : `, ${slotName}`}`;
                  const canReconnect = !connection.usageAvailable && connection.planType !== "local" && connection.you;
                  const usage = connection.usageAvailable ? usageSummary(connection.limits) : null;
                  // Only a used-up limit is named, in red; otherwise the row shows just its percent.
                  const note = connection.planType === "local"
                    ? "Local Codex account"
                    : usage !== null ? usage.reached
                      : connection.you ? "Usage unavailable · reconnect to see it" : `Usage unavailable · ask ${connection.name} to reconnect`;
                  const noteId = `${rosterId}-${index}`;
                  // A used-up account fades, but its red limit line stays at full strength.
                  const dimmed = !connection.selected && !connection.available;
                  return (
                    <div className="group/row flex min-w-0 items-center gap-1" key={`${connection.principalId}:${connection.account}`}>
                      <button
                        aria-describedby={[note !== null ? noteId : null, usage !== null && usage.percent > 0 ? `${noteId}-usage` : null].filter(Boolean).join(" ") || undefined}
                        aria-label={connection.selected ? `${name}, in use` : connection.available ? `Use ${name}` : `${name}, limit reached`}
                        aria-pressed={connection.selected}
                        className={`flex h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-md px-2 text-left text-[13px] leading-[18px] transition-colors hover:bg-black/[0.04] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default dark:hover:bg-white/[0.04]${connection.selected ? " bg-black/[0.06] hover:bg-black/[0.06] dark:bg-white/[0.06] dark:hover:bg-white/[0.06]" : ""}${dimmed ? " hover:bg-transparent dark:hover:bg-transparent" : ""}`}
                        disabled={loading || connection.selected || !connection.available}
                        onClick={() => void handleUseConnection(connection.principalId, connection.account)}
                        type="button"
                      >
                        <OwnerAvatar ariaLabel={connection.name} className={`size-6 text-[10px]${dimmed ? " opacity-50" : ""}`} name={connection.name} tone="muted" />
                        <OverflowHint className={`min-w-0 flex-1 truncate text-foreground${dimmed ? " opacity-50" : ""}`} label={name}>
                          {connection.name}{connection.you && <span className="text-muted-foreground"> (you)</span>}{slotName !== null && <span className="text-muted-foreground"> · {slotName}</span>}
                        </OverflowHint>
                        {note !== null && <span className={`max-w-[60%] shrink-0 truncate text-[12px] ${usage?.reached ? "text-[var(--danger)]" : "text-muted-foreground"}`} id={noteId}>{note}</span>}
                        {usage !== null && usage.percent > 0 && (
                          <Hint label={usage.detail}>
                            <span className="shrink-0 tabular-nums text-muted-foreground">{usage.percent}%<span className="sr-only" id={`${noteId}-usage`}>{usage.detail}</span></span>
                          </Hint>
                        )}
                        <CheckIcon aria-hidden="true" className={`size-3.5 shrink-0${connection.selected ? "" : " invisible"}`} />
                      </button>
                      {canReconnect && (
                        <Hint label="Reconnect">
                          <button
                            aria-label="Reconnect"
                            className="icon-button cursor-pointer opacity-0 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
                            disabled={loading}
                            onClick={() => void handleReconnect(connection.account)}
                            type="button"
                          >
                            <ReloadIcon aria-hidden="true" className="size-3.5" />
                          </button>
                        </Hint>
                      )}
                      {connection.you && connection.account !== (account?.currentAccount ?? "codex") && (
                        <Hint label="Remove account">
                          <button
                            aria-label={`Remove ${name}`}
                            className="icon-button cursor-pointer opacity-0 transition-opacity focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
                            disabled={loading}
                            onClick={() => void handleDisconnect(connection.account)}
                            type="button"
                          >
                            <UnplugIcon aria-hidden="true" className="size-3.5" />
                          </button>
                        </Hint>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {!loginInFlight && account?.selectionErrorCode === "selected_model_unavailable" && (
            <p className="market-text" role="alert">
              Your previous model is no longer available. Choose a replacement in the chat model selector before starting another turn.
            </p>
          )}

          {loginInFlight && (
            <div className="flex flex-col gap-3">
              {loginExpired ? (
                <div className="py-2 text-center">
                  <p className="text-caption text-neutral-500 dark:text-neutral-400">
                    This sign-in attempt expired. Try again to get a new device code.
                  </p>
                </div>
              ) : login !== null ? (
                <>
                  <p className="market-text">
                    To connect Codex, copy the device code, then open the sign-in link and enter it.
                  </p>

                  <div className="flex flex-col gap-3">
                    {/* Step 1 */}
                    <div className="flex flex-col gap-1.5 w-full">
                      <span className="text-chip text-neutral-800 dark:text-neutral-200">
                        1. Device code
                      </span>
                      <div className="w-full h-10 px-3.5 py-1.5 rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-card text-neutral-900 dark:text-white text-caption flex items-center justify-between gap-3">
                        <code className="font-mono text-item-title text-neutral-900 dark:text-white select-all">
                          {login.userCode}
                        </code>
                        <CopyIconButton label="code" value={login.userCode} />
                      </div>
                    </div>

                    {/* Step 2 */}
                    <div className="flex flex-col gap-1.5 w-full">
                      <span className="text-chip text-neutral-800 dark:text-neutral-200">
                        2. Sign-in link
                      </span>
                      <div className="w-full h-10 px-3.5 py-1.5 rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-card text-neutral-900 dark:text-white text-caption flex items-center justify-between gap-3">
                        <a
                          className="font-mono text-caption text-foreground underline decoration-foreground/35 underline-offset-2 hover:decoration-foreground truncate"
                          href={login.verificationUri}
                          rel="noreferrer"
                          target="_blank"
                        >
                          {login.verificationUri}
                        </a>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <CopyIconButton label="link" value={login.verificationUri} />
                          <a
                            aria-label="Open sign-in link"
                            className={iconActionClassName}
                            href={login.verificationUri}
                            rel="noreferrer"
                            target="_blank"
                            title="Open sign-in link"
                          >
                            <ExternalLinkIcon aria-hidden />
                          </a>
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          )}

        </Modal>
      )}
    </>
  );
}

/** The workspace's Codex accounts while their first read is in flight, row for row. */
function CodexRosterSkeleton() {
  return (
    <section aria-busy="true" aria-label="Loading Codex accounts" className="mt-3 flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-3 px-2">
        <SkeletonLine line={16} className="h-2.5 w-[112px]" />
        <Skeleton className="size-[26px] rounded-[6px]" />
      </div>
      <div className="flex min-w-0 flex-col gap-px">
        {[0, 1, 2].map((row) => (
          <div className="flex h-[34px] min-w-0 items-center gap-2 px-2" key={row}>
            <Skeleton className="size-5 rounded-full" delay={row * 60} />
            <div className="min-w-0 flex-1">
              <SkeletonLine line={16} className="h-3 w-[120px]" delay={row * 60} />
            </div>
            <Skeleton className="size-4 rounded-full" delay={row * 60 + 30} />
            <Skeleton className="size-4 rounded-full" delay={row * 60 + 30} />
            <span className="size-3.5" />
          </div>
        ))}
      </div>
    </section>
  );
}

const DISMISSED_CODEX_ERROR_KEY = "puffle:codex-dismissed-error";

/** The Codex failure this browser was told to stop showing, if any. */
function readDismissedCodexError(): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(DISMISSED_CODEX_ERROR_KEY);
  } catch {
    return null;
  }
}

function writeDismissedCodexError(code: string | null) {
  try {
    if (code === null) window.localStorage.removeItem(DISMISSED_CODEX_ERROR_KEY);
    else window.localStorage.setItem(DISMISSED_CODEX_ERROR_KEY, code);
  } catch { /* Remembered for this visit only. */ }
}

function formatCodexReset(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "later";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
}

function errorMessageForCode(code: string): string {
  switch (code) {
    case "claude_invalid_token":
      return "Paste the subscription token from claude setup-token, not an Anthropic API key.";
    case "claude_authentication_required":
      return "Claude rejected this token. Run claude setup-token again to reconnect.";
    case "claude_account_blocked":
      return "Your Claude subscription cannot be used right now. Check billing, verification or your organization's settings in your Anthropic account, then connect again.";
    case "claude_rate_limited":
      return "Your Claude subscription is at its usage limit. Try again after it resets.";
    case "claude_model_unavailable":
      return "That Claude model is not available on your subscription. Choose another Claude model.";
    case "claude_connection_changed":
      return "Your Claude connection changed in another tab while this token was being verified. Check the current state, then connect again if needed.";
    case "claude_unavailable":
    case "claude_invalid_response":
      return "Could not verify your Claude subscription. Try again shortly.";
    case "local_codex_account":
      return "This local app uses your computer's Codex sign-in. Manage that sign-in in Codex.";
    case "connection_member_not_found":
      return "This person is no longer in your organization. Choose another connection.";
    case "model_account_not_connected":
      return "This connection is no longer available. Refresh the list and choose another connection.";
    case "selected_model_unavailable":
      return "Your previous model is no longer available. Choose a replacement model.";
    case "codex_account_not_configured":
      return "Codex account connections are not configured; contact support.";
    case "codex_account_revoke_failed":
      return "Cleanup failed. Click Retry cleanup to try again.";
    case "codex_account_login_start_failed":
      return "The Codex connection could not be started. Try again.";
    case "codex_account_invalid_signature":
      return "The Codex connection result could not be verified. Try connecting again.";
    case "model_account_stale":
      return "A newer connection attempt is in progress.";
    case "model_account_state_invalid":
      return "The login link has expired or already been used.";
    case "model_account_active":
      return "The Codex account is active. Disconnect it before going back to the included model.";
    case "model_account_transitioning":
      return "The connection is changing. Wait for it to finish before switching.";
    case "result_required":
      return "No login result was provided.";
    default:
      if (code.startsWith("pattystack_")) {
        return "That request could not be completed. Try again or contact support.";
      }
      return `Model account error: ${code}`;
  }
}

function messageFor(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (cause instanceof DOMException && cause.name === "TimeoutError") {
    return "The request took too long. Try again.";
  }
  if (cause instanceof ApiError && /^[a-z0-9_]+$/.test(message)) {
    return errorMessageForCode(message);
  }
  return message.replace(/patty\s*stack/gi, "the included model");
}

const BYOK_ITEM_COPY: Record<ModelProviderKey["provider"], { name: string; placeholder: string }> = {
  openai: { name: "OpenAI", placeholder: "sk-..." },
  anthropic: { name: "Anthropic", placeholder: "sk-ant-..." },
  openrouter: { name: "OpenRouter", placeholder: "sk-or-..." }
};

export function ClaudeSubscriptionItem({ initialAccount = null, open, onOpen, onClose, onUseModel, onChanged }: {
  /** What the page already read, so the row starts in its real state instead of "Connect". */
  initialAccount?: ClaudeSubscriptionAccount | null;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onUseModel?: () => void;
  onChanged?: () => void;
}) {
  const [account, setAccount] = useState<ClaudeSubscriptionAccount | null>(initialAccount);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [repairAccount, setRepairAccount] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const accountLoadSequence = useRef(0);
  const connected = account?.configured === true;
  const accounts = account?.accounts ?? [];
  const currentAccount = account?.account ?? undefined;
  const refreshAccount = useCallback(async () => {
    const sequence = ++accountLoadSequence.current;
    try {
      const next = await getClaudeSubscriptionAccount();
      if (sequence === accountLoadSequence.current) setAccount(next);
    } catch (cause) {
      if (sequence !== accountLoadSequence.current) return;
      setAccount(null);
      throw cause;
    }
  }, []);
  // Only a close transition skips the read; StrictMode's repeated setup
  // must replace the read canceled by cleanup.
  const wasOpen = useRef(false);
  useEffect(() => {
    const closing = wasOpen.current && !open;
    wasOpen.current = open;
    if (closing) return;
    void refreshAccount().catch(() => setError("Could not load your Claude connection. Try again."));
    return () => { accountLoadSequence.current++; };
  }, [open, refreshAccount]);
  useEffect(() => { if (!open) { setTyped(""); setLabel(""); setEditing(false); setAdding(false); setRepairAccount(null); setConfirmDisconnect(false); } }, [open]);

  const refreshAfterFailure = async (cause: unknown) => {
    await refreshAccount().catch(() => undefined);
    setConfirmDisconnect(false);
    setError(messageFor(cause));
    onChanged?.();
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    accountLoadSequence.current++;
    const cacheEpoch = queryCacheEpoch();
    try {
      const next = await connectClaudeSubscriptionAccount(typed, {
        ...(adding ? { addAccount: true } : (repairAccount ?? currentAccount) === undefined ? {} : { account: repairAccount ?? currentAccount }),
        ...(label.trim() ? { label: label.trim() } : {})
      });
      accountLoadSequence.current++;
      setAccount(next);
      writeQuery(["claude-account"], next, { persist: true, epoch: cacheEpoch });
      // The token leaves the field only once it is stored, so a rate limit or
      // outage keeps the retry one click away.
      setTyped("");
      setLabel("");
      setEditing(false);
      setAdding(false);
      setRepairAccount(null);
      onChanged?.();
    } catch (cause) { await refreshAfterFailure(cause); }
    finally { setBusy(false); }
  };
  const remove = async (key: string) => {
    setBusy(true);
    setError(null);
    accountLoadSequence.current++;
    const cacheEpoch = queryCacheEpoch();
    try {
      const next = await disconnectClaudeSubscriptionAccount(key);
      accountLoadSequence.current++;
      setAccount(next);
      writeQuery(["claude-account"], next, { persist: true, epoch: cacheEpoch });
      onChanged?.();
    } catch (cause) { await refreshAfterFailure(cause); }
    finally { setBusy(false); }
  };
  const select = async (key: string) => {
    setBusy(true);
    setError(null);
    accountLoadSequence.current++;
    try {
      const next = await selectClaudeSubscriptionAccount(key);
      accountLoadSequence.current++;
      setAccount(next);
      onChanged?.();
    } catch (cause) { await refreshAfterFailure(cause); }
    finally { setBusy(false); }
  };
  const disconnect = async () => {
    if (!confirmDisconnect) { setConfirmDisconnect(true); return; }
    setBusy(true);
    setError(null);
    accountLoadSequence.current++;
    const cacheEpoch = queryCacheEpoch();
    try {
      const next = await disconnectClaudeSubscriptionAccount(currentAccount);
      accountLoadSequence.current++;
      setAccount(next);
      writeQuery(["claude-account"], next, { persist: true, epoch: cacheEpoch });
      setConfirmDisconnect(false);
      onChanged?.();
    } catch (cause) { await refreshAfterFailure(cause); }
    finally { setBusy(false); }
  };
  return <>
    <MarketRow action={connected ? "Manage" : "Connect"} badge={connected ? "Connected" : "Subscription"} brand
      description={connected ? "Use your connected Claude subscription" : "Use your own Claude subscription, not an API key"}
      mark={<BrandTile brand="claude"><ProviderMark provider="claude" /></BrandTile>}
      name="Claude subscription" onOpen={onOpen} providerCard state={connected ? "connected" : "not_connected"} />
    {open && <Modal badge={connected ? "Connected" : undefined} brand
      mark={<BrandTile brand="claude"><ProviderMark provider="claude" /></BrandTile>}
      onClose={onClose} title="Claude subscription" maxWidth="md" error={error ?? undefined} onDismissError={() => setError(null)}
      footer={<footer className="confirm-actions shrink-0">
        {connected && <button className="button" disabled={busy} onClick={() => void disconnect()} type="button">
          {confirmDisconnect ? "Confirm disconnect" : "Disconnect"}
        </button>}
        {(editing || adding || !connected)
          ? <button className="button primary" disabled={busy || !typed.trim()} onClick={() => void save()} type="button">
            {busy ? "Verifying..." : adding ? "Add account" : "Connect Claude"}
          </button>
          : onUseModel && <button className="button primary" disabled={busy} onClick={onUseModel} type="button">Use Claude</button>}
      </footer>}>
      {(editing || adding || !connected) && <p className="market-text">run <span className="inline-flex items-center gap-1 align-middle"><code className="select-all">claude setup-token</code><CopyIconButton label="command" value="claude setup-token" /></span> on your computer</p>}
      {connected && !editing && !adding && <ClaudeUsage usage={account?.usage ?? null} actions={
        // Like the Codex window: the small ways to change accounts sit beside the section's heading.
        <div className="flex items-center gap-0.5">
          <Hint label="Add another account">
            <button aria-label="Add another account" className="icon-button cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50" disabled={busy} onClick={() => { setAdding(true); setConfirmDisconnect(false); }} type="button"><PlusIcon aria-hidden="true" className="size-3.5" /></button>
          </Hint>
          <Hint label="Replace token">
            <button aria-label="Replace token" className="icon-button cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-default disabled:opacity-50" disabled={busy} onClick={() => setEditing(true)} type="button"><PencilIcon aria-hidden="true" className="size-3.5" /></button>
          </Hint>
        </div>
      } />}
      {(accounts.length > 1 || accounts.some((entry) => entry.label !== null || !entry.selected)) && !adding && !editing && <section aria-label="Your Claude accounts" className="mt-1 flex min-w-0 flex-col gap-1">
        <span className="text-[12px] font-[510] text-muted-foreground">Your Claude accounts</span>
        {accounts.map((entry, index) => (
          <div className="flex min-w-0 items-center gap-3 rounded-[var(--puffle-radius-md)] px-2 py-2 transition-colors hover:bg-[var(--hover)]" key={entry.account}>
            <div className="min-w-0 flex-1">
              <div className="truncate text-action text-puffle">{entry.label ?? `Claude account ${index + 1}`}</div>
              <div className="mt-0.5 text-caption text-puffle-muted">
                {entry.configured ? "Connected" : entry.status === "reauthentication_required" ? "Needs a new token" : "Unavailable"}
              </div>
            </div>
            <button
              className={`button small shrink-0${entry.selected ? " primary" : ""}`}
              disabled={busy || entry.selected || !entry.configured}
              onClick={() => void select(entry.account)}
              type="button"
            >
              {entry.selected ? "In use" : "Use account"}
            </button>
            {!entry.selected && !entry.configured && <button className="button small shrink-0" disabled={busy}
              onClick={() => { setRepairAccount(entry.account); setEditing(true); setConfirmDisconnect(false); }} type="button">
              Replace token
            </button>}
            {!entry.selected && <button aria-label={`Remove ${entry.label ?? `Claude account ${index + 1}`}`} className="button small shrink-0" disabled={busy}
              onClick={() => void remove(entry.account)} type="button">
              Remove
            </button>}
          </div>
        ))}
      </section>}
      {(editing || adding || !connected) && <label className="field">
        <span className="field-label">Claude subscription token</span>
        <input autoComplete="off" className="field-input mono" name="claude-subscription-token" onChange={(event) => setTyped(event.target.value)}
          placeholder="sk-ant-oat01-..." type="password" value={typed} disabled={busy} spellCheck={false} />
      </label>}
      {(adding || (!connected && accounts.length > 0)) && <label className="field">
        <span className="field-label">Name (optional)</span>
        <input autoComplete="off" className="field-input" name="claude-account-label" onChange={(event) => setLabel(event.target.value)}
          placeholder="Work, personal..." value={label} disabled={busy} maxLength={60} />
      </label>}
      {account?.status === "reauthentication_required" && <p className="market-text">
        {account.lastErrorCode === "claude_account_blocked"
          ? "Claude refused your subscription: check billing, verification or your organization's settings in your Anthropic account, then generate a new token to reconnect."
          : "Your Claude token expired or was revoked. Generate a new token to reconnect."}
      </p>}
      {confirmDisconnect && <p className="market-text">Disconnect {accounts.length > 1 ? "the Claude account in use" : "Claude"} in every workspace? Puffle forgets its copy of the token. You can also revoke the token in your Claude account.</p>}
    </Modal>}
  </>;
}

/** The member's Claude plan limits as rings, one quiet row per window. */
function ClaudeUsage({ usage, actions }: { usage: NonNullable<ClaudeSubscriptionAccount["usage"]> | null; actions?: ReactNode }) {
  const limits = usage?.limits ?? [];
  return (
    <section aria-label="Claude usage" className="flex min-w-0 flex-col gap-1">
      <div className="flex h-7 items-center justify-between gap-3 px-2">
        <span className="text-[12px] font-[510] text-muted-foreground">Usage</span>
        {actions}
      </div>
      {limits.length === 0 ? (
        <p className="px-2 py-1.5 text-[13px] leading-[18px] text-muted-foreground">Shows after your next Claude chat.</p>
      ) : (
        <div className="flex min-w-0 flex-col gap-px">
          {limits.map((limit) => (
            <div className="flex h-[34px] min-w-0 items-center gap-2 rounded-md px-2 text-[13px] leading-[18px]" key={limit.label}>
              <span className="min-w-0 flex-1 truncate text-foreground">{limit.label}</span>
              <UsageRing limit={limit} showLabel={false} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * A provider a member can run their own API key with. The key is write-only
 * here: it is pasted, verified against the provider once, and sealed; the item
 * then only ever reports whether a key exists.
 */
export function ModelProviderKeyItem({
  provider,
  keyState,
  open,
  onOpen,
  onClose,
  onChanged,
  onUseModel
}: {
  provider: ModelProviderKey["provider"];
  keyState: ModelProviderKey | null;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  onChanged: (next: ModelProviderKey) => void;
  onUseModel?: (provider: ModelProviderKey["provider"]) => void;
}) {
  const copy = BYOK_ITEM_COPY[provider];
  const [typed, setTyped] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const connected = keyState?.configured === true;

  const handleSave = useCallback(async () => {
    setBusy("save");
    setError(null);
    try {
      const next = await saveModelProviderKey(provider, typed);
      setTyped("");
      setEditing(false);
      onChanged(next);
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setBusy(null);
    }
  }, [onChanged, provider, typed]);

  const handleRemove = useCallback(async () => {
    setBusy("remove");
    setError(null);
    try {
      const next = await removeModelProviderKey(provider);
      setConfirmingRemove(false);
      onChanged(next);
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      setBusy(null);
    }
  }, [onChanged, provider]);

  return (
    <>
      <MarketRow
        action={connected ? "Manage" : "Add key"}
        badge={connected ? "Connected" : "API key"}
        brand
        description={connected ? `${copy.name} API key connected` : `Use your own ${copy.name} API key`}
        mark={<BrandTile brand={provider}><ProviderMark provider={provider} /></BrandTile>}
        name={copy.name}
        onOpen={onOpen}
        providerCard
        state={connected ? "connected" : "not_connected"}
      />
      {open && (
        <Modal
          badge={connected ? "Connected" : undefined}
          brand
          mark={<BrandTile brand={provider}><ProviderMark provider={provider} /></BrandTile>}
          onClose={onClose}
          title={copy.name}
          maxWidth="md"
          error={error ?? undefined}
          onDismissError={() => setError(null)}
          footer={
            <footer className="confirm-actions shrink-0">
              <div className="flex items-center justify-between gap-3 w-full">
                <div>
                  {connected && (
                    <button
                      className="button"
                      disabled={busy !== null}
                      onClick={() => setConfirmingRemove(true)}
                      type="button"
                    >
                      Remove key
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-3 ml-auto">
                  {(editing || !connected) ? (
                    <button
                      className="button primary"
                      disabled={busy !== null || typed.trim().length === 0}
                      onClick={handleSave}
                      type="button"
                    >
                      {busy === "save" ? "Verifying..." : "Save key"}
                    </button>
                  ) : (
                    <>
                      <button
                        className="button"
                        disabled={busy !== null}
                        onClick={() => setEditing(true)}
                        type="button"
                      >
                        Replace key
                      </button>
                      {onUseModel !== undefined && (
                        <button
                          className="button primary"
                          disabled={busy !== null}
                          onClick={() => onUseModel(provider)}
                          type="button"
                        >
                          Use {copy.name}
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            </footer>
          }
        >
          <p className="market-text">
            {connected
              ? `Your ${copy.name} key is stored. New turns on a ${copy.name} model use it instead of the included model.`
              : `Paste your ${copy.name} API key. Puffle checks it with ${copy.name} once, then keeps it sealed; it is never shown again.`}
          </p>
          {(editing || !connected) && (
            <label className="field">
              <span className="field-label">API key</span>
              <input
                autoComplete="off"
                className="field-input mono"
                name={`${provider}-api-key`}
                onChange={(event) => setTyped(event.target.value)}
                placeholder={copy.placeholder}
                type="password"
                value={typed}
              />
            </label>
          )}
          {connected && keyState?.connectedAt !== null && keyState?.connectedAt !== undefined && (
            <p className="model-account-footnote">Saved {formatCodexReset(keyState.connectedAt)}.</p>
          )}
        </Modal>
      )}
      {confirmingRemove && (
        <ConfirmDialog
          busy={busy === "remove"}
          busyLabel="Removing"
          confirmLabel="Remove key"
          onCancel={() => setConfirmingRemove(false)}
          onConfirm={() => void handleRemove()}
          title={`Remove your ${copy.name} key?`}
        >
          <p className="market-text">
            Turns that use {copy.name} will stop until you pick the included model or add a key again.
          </p>
        </ConfirmDialog>
      )}
    </>
  );
}
