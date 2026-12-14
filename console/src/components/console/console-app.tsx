"use client";

import { forgetTranscriptCache } from "@/lib/transcript-cache";
import { dispatchChatTrace } from "@/lib/chat-trace-events";
import { streamReadTotals, streamReadsSince, traceEnvironment, traceErrorName, traceReadRetry, type ChatTraceFields } from "@/lib/replay-trace";
import { SessionReplay } from "./session-replay";
import { ChatOpenPerformance } from "@/lib/chat-open-performance";
import { announceTourProgress, ProductTour } from "./product-tour";

import { useIdentityAuth, useIdentitySignOut } from "@/lib/identity";
import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type ReactElement, type SetStateAction } from "react";
import { flushSync } from "react-dom";
import { prepareComposerHandoff, type ComposerHandoff } from "@/lib/composer-handoff";
import { ChatAppearanceProvider } from "@/components/console/chat-appearance";
import { ChatSkeleton, NewChatSkeleton } from "@/components/console/chat-skeleton";
import { AgentFirstRunSkeleton } from "@/components/console/agent-conversation-pending";
import { officialIntegrationAddresses } from "@/components/console/connector-brand";
import { preloadIntegrationLogos } from "@/components/console/integration-logo";
import { PAGE_SKELETON_LABELS, PAGE_SKELETONS, PageSkeleton } from "@/components/console/page-skeleton";
import { ConsoleErrorBoundary } from "@/components/console/console-error-boundary";
import { AutomationsPane } from "@/components/console/automations-pane";
import { agentAvatarShape, agentAvatarTone, automationAgentAvatarPath } from "../../../../agent/lib/automation-agent-avatar-art.ts";
import { AgentPageHeading, AgentsTopbarHeading, NewAgentTopbarHeading, agentComposerContext, newAgentComposerContext, newAgentOpening } from "@/components/console/agent-page";
import { AgentsColumn, agentCreator, agentEditableBy, firstAgent } from "@/components/console/agents-column";
import { AgentAvatarsProvider } from "@/components/console/agent-mark";
import { AgentConversationNotices } from "@/components/console/agent-conversation-notices";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { ChatSearchDialog } from "@/components/console/chat-search-dialog";
import { consoleCommands, DOCS_URL } from "@/components/console/console-commands";
import { findAgentConversation, keepListedConversation } from "@/lib/agent-conversation";
import { addressedAutomationTab, currentAutomationTab, type AutomationTab } from "@/components/console/automation-form/detail-tabs";
import { automationOccurrenceAt } from "@/lib/automation-transcript";
import { AutomationsWaiting } from "@/components/console/automations-waiting";
import { agentsLayout } from "@/components/console/pane-header";
import { ConnectionsPane } from "@/components/console/connection-pane";
import { useSupportEmail } from "@/lib/use-support-email";
import { useKeyboardShortcut } from "@/lib/use-keyboard-shortcut";
import { MembersPane } from "@/components/console/members-pane";
import { AccountPane } from "@/components/console/account-pane";
import { OrganizationPane } from "@/components/console/organization-pane";
import { EnvironmentPane } from "@/components/console/environment-pane";
import { McpPane } from "@/components/console/mcp-pane";
import { ExperimentalPane } from "@/components/console/experimental-pane";
import { InstructionsPane } from "@/components/console/instructions-pane";
import { SkillsPane } from "@/components/console/skills-pane";
import { SetupPane } from "@/components/console/setup-pane";
import { SettingsPane, SettingsSidebar } from "@/components/console/settings-pane";
import { Sidebar, SidebarResizer, chatIdOf, isSettingsView } from "@/components/console/sidebar";
import { DrivesPane } from "@/components/console/drives-pane";
import { MemoryPane, MemoryPaneSkeleton } from "@/components/console/memory-pane";
import { ModelsPane } from "@/components/console/models-pane";
import { Workspace, type WorkspaceProps } from "@/components/console/workspace";
import type { EarlierHistoryTarget } from "@/components/console/transcript";
import { ChatDraftUploadsProvider } from "@/components/console/chat-draft-uploads";
import { browserComposerDraftStore, moveComposerDraft } from "@/lib/composer-draft-client";
import { keepDraft, moveDraftForRetry, restoredAttachmentForFile, settleAcceptedDraft } from "@/components/console/composer";
import type { ComposerAttachment } from "@/lib/eve-chat";
import { waitForSessionActivity } from "@/lib/session-stream";
import { useToast } from "@/components/ui/toast-indicator";
import { bindQueryCacheRole, peekQuery, queryAgeMs, queryCacheEpoch, queryCacheScopeFor, setQueryCacheScope, writeQuery } from "@/lib/query-cache";
import { accountChangeCount } from "@/lib/connection-changes";
import {
  ApiError,
  chooseModel,
  chooseReasoningEffort,
  getInstructions,
  getChatBootstrap,
  isChatContinuationRecorded,
  getChatDraftResolutions,
  getModel,
  getModelAccount,
  getOrganization,
  getSetup,
  getSession,
  indexChatText,
  listChannels,
  listAgents,
  listAgentRuns,
  CHAT_LIST_PAGE_SIZE,
  listChats,
  listConnections,
  listSkills,
  claimSetup,
  continueChat,
  archiveChat,
  deleteChat,
  previewSessionToken,
  renameAgent,
  setAgentAvatar,
  type AgentAvatarChange,
  renameChat,
  registerChatDraft,
  rejectChatDraft,
  saveChat,
  settleChatStatus,
  type Channel,
  type ConnectionsResponse,
  type Agent,
  type AgentRun,
  type AgentRunPage,
  type BillingState,
  type ChatListView,
  type ChatOrigin,
  type ChatSummary,
  type DirectChatBootstrap,
  type Connection,
  type ConversationStatus,
  type ExternalInventory,
  type GitHubConnectionSummary,
  type ModelInfo,
  type ModelAccount,
  type OrgConfigPermissions,
  type OrgDirectory,
  type OrgInstructions,
  type Skill,
  type SkillLimits,
  type SetupConnectionIntent,
  type SetupDestination,
  type SetupStatus,
  type SetupStepId,
  splitIntegrationChannels
} from "@/lib/console-api";
import { SubscriptionPane, dismissFreePlanNotice, freePlanNotice, freePlanNoticeIsDismissed, freePlanNoticeScope, getBilling, watchPreviewAutomationTick } from "@/lib/edition";
import { BILLING_SETTINGS } from "@/lib/edition-flags";
import { useTheme } from "@/lib/theme";
import { connectionReadFailureReason, reportConnectionReadFailure } from "@/lib/connection-read-telemetry";
import { sameModelAccount } from "@/lib/model-account-presentation";
import { watchAgentHealth } from "@/lib/agent-health-refresh";
import { agentReconnectAccounts } from "@/lib/agent-reconnect";
import type { FreePlanNotice } from "@/lib/plan-notice";
import { ModelAccountLoadSequence } from "@/lib/pending-model-login";
import {
  reconcileOptimisticRuns,
  reconcileTerminalRepairs,
  updateOptimisticRun,
  type OptimisticRun
} from "@/lib/optimistic-running";
import {
  EMPTY_HYDRATION,
  continuable,
  continuationContext,
  continuationHydration,
  isChatCopySessionId,
  followTurn,
  hasEarlierLiveTurnPage,
  hydrateChat,
  hydrateChatCursor,
  mergeChatReplayHydration,
  readEarlierChatPage,
  prependChatReplayPage,
  hydrationLiveTurnId,
  readSettledRunStatus,
  type RunStatusRecovery,
  rememberContinuationHydration,
  rememberReplay,
  reopeningChatHydration,
  sendFailureMessage,
  settledRunFromEvents,
  type ChatHydration
} from "@/lib/eve-chat";
import { recoverChatRead, terminalChatReadAuthError, waitForChatReadRecovery } from "@/lib/chat-read-recovery";
import { advanceWorkspaceSeed } from "@/lib/workspace-seed";
import { chatExecutionRecovery } from "@/lib/chat-execution-recovery";
import {
  beginHistoricalTranscriptLoad,
  cancelHistoricalTranscript,
  historicalTranscriptAfterLoadFailure,
  historicalTranscriptHasCurrentTurn,
  createHistoricalTranscriptRepairPacer,
  historicalTranscriptStatus,
  transcriptLoadingPhase,
  historicalTranscriptSearchText,
  historicalContextReady,
  hasCancelledReasoningPrefix,
  initialHistoricalTranscript,
  HistoricalTranscriptLoadSequence,
  HistoricalTranscriptRequestError,
  loadRecentTranscriptContext,
  prependHistoricalMessages,
  projectHistoricalTranscriptMessageTimestamps,
  rememberVisibleHistoricalTranscript,
  requestHistoricalTranscriptRepair,
  restartHistoricalTranscript,
  savedTranscriptHoldsTurn,
  waitForHistoricalTranscript,
  type HistoricalTranscriptLoadClaim,
  type HistoricalTranscriptState,
  type HistoricalContextScope
} from "@/lib/historical-transcript";
import {
  catchUpChatLog,
  ChatLogStore,
  continuesOpenChat,
  chatLogEntryKeyForMessage,
  chatLogTranscript,
  fetchChatLogOpen,
  loadChatLogForContext,
  loadChatLogThrough,
  loadOlderChatLog,
  openChatLog,
  type ChatLogOpenResponse,
  type ChatLogState
} from "@/lib/chat-log-client";
import { readTranscriptPosition } from "@/lib/transcript-position";
import { linkQueueForRetry, readQueue } from "@/lib/message-queue";
import type { TranscriptEvent as MessageStreamEvent } from "@/lib/transcript-events";
import {
  chatViewAfterFailedRead,
  loadSeenChats,
  markChatSeen,
  mergePriorSessionIds,
  seedSeenChats,
  storeSeenChats,
  unreadChatIds,
  type SeenChats
} from "@/lib/chat-reads";
import { automationsUnseen, latestAutomationChange, loadAutomationsSeen, storeAutomationsSeen } from "@/lib/automation-reads";
import { forgetAgentConversation, recallAgentConversation, rememberAgentConversation } from "@/lib/agent-conversation-memory";
import { agentErrorMessage } from "@/lib/agent-error-message";
import { ChatContinuationQueue } from "@/lib/chat-continuation";
import { repairChatStatuses, statusRepairDelay } from "@/lib/chat-status-repair";
import { useChatSounds } from "@/lib/chat-completion-sound";
import {
  clearPendingChatMessage,
  keepPendingChatMessage,
  keepPendingDraftChats,
  messageReceivedMatchesPending,
  movePendingChatMessage,
  pendingMessageReceived,
  pendingTurnFollowStreamIndex,
  readPendingChatMessage,
  readPendingDraftChats,
  readRetainedPendingChatMessages,
  type PendingChatMessage,
  type PendingDraftChatIdentity
} from "@/lib/pending-chat-message";
import {
  activeChatSession,
  agentSectionForPath,
  automationIdForPath,
  AUTOMATION_DIRECTORY_PATH_ID,
  chatSessionForPath,
  consoleViewForPath,
  initialConsoleView,
  isConsoleView,
  nextRouteOfHistoryState,
  pathForAgentSection,
  pathForAutomation,
  pathForConsoleView,
  pathForSubscriptionSubTab,
  reusesOpenChat,
  subscriptionSubTabForPath,
  type ConsoleView,
  type SubscriptionSubTab
} from "@/lib/console-routes";
import {
  CHAT_TERMINAL_ACTIVITY_KEY,
  parseChatTerminalActivity,
  publishChatTerminalActivity,
  readChatTerminalActivity,
  terminalChatTurnId,
  type ChatTerminalActivity
} from "@/lib/chat-tab-sync";

/**
 * One open chat. `key` is what the workspace is mounted on, so a chat that
 * starts as a draft keeps its mounted eve session once eve assigns an id
 * mid-turn; `sessionId` is that assigned id, or null while the chat is new.
 */
interface OpenChat {
  key: string;
  sessionId: string | null;
  /** Sessions this chat outlived, replayed before `sessionId` on open. */
  priorSessionIds?: readonly string[];
  /** Runtime status from the chat index, used to disambiguate a mid-turn page. */
  status?: ConversationStatus;
  /** The durable sequence the stored status was written for. */
  runSequence?: number;
  /** A newer index sequence made the cached settled cursor unsafe. */
  ignoreReplayCursor?: boolean;
}

type ReplayOpeningState = { pending: boolean; revalidatingCache: boolean };
type ReplayOpeningAction =
  | { type: "open"; pending: boolean; revalidatingCache: boolean }
  | { type: "pending"; pending: boolean };

function replayOpeningReducer(state: ReplayOpeningState, action: ReplayOpeningAction): ReplayOpeningState {
  if (action.type === "open") return { pending: action.pending, revalidatingCache: action.revalidatingCache };
  return { pending: action.pending, revalidatingCache: action.pending && state.revalidatingCache };
}

const CHAT_LIST_FRESH_MS = 30_000;
/** How long a send in a finished chat waits for saved history to show the run's last turn. */
const CURRENT_TURN_SEND_HOLD_MS = 10_000;
/** Tries for a chat's first history read before it offers "Try again". */
const CHAT_OPEN_READ_ATTEMPTS = 3;
const DRAFT_REGISTRATION_GRACE_MS = 35_000;
const DRAFT_RECONCILIATION_INTERVAL_MS = 30_000;
const UNSENT_DRAFT_KEY_PREFIX = "console-unsent-draft:";
/** The keyframes in console.css that move the nav, the agents list and the page together. */
const AGENTS_MOTION_ANIMATIONS = new Set(["agents-slide", "agents-nav-edge", "agents-nav-hold"]);

interface SessionError {
  code: string;
  message: string;
  status: number;
  incident?: string;
  retryable: boolean;
}

interface StoredTranscriptLoad {
  readonly controller: AbortController;
  readonly claim: HistoricalTranscriptLoadClaim;
  context?: HistoricalContextScope;
  currentProofKey?: string;
}

type PendingDraftChat = PendingDraftChatIdentity;

function recoverPendingDraftChats(tenantKey: string): PendingDraftChat[] {
  return readPendingDraftChats(tenantKey).filter((draft) =>
    readPendingChatMessage(draft.draftKey) !== null
    || keepPendingChatMessage(draft.draftKey, draft.message)
  );
}

function reconcilePendingDraftChats(
  pending: readonly PendingDraftChat[],
  chats: readonly ChatSummary[],
  preparingDraftKeys: ReadonlySet<string>
): { matches: { chat: ChatSummary; draft: PendingDraftChat }[]; remaining: PendingDraftChat[] } {
  if (pending.length === 0) return { matches: [], remaining: [] };
  const available = [...chats];
  const matches: { chat: ChatSummary; draft: PendingDraftChat }[] = [];
  const remaining: PendingDraftChat[] = [];
  for (const draft of pending) {
    if (preparingDraftKeys.has(draft.draftKey)
      || (draft.message.agentInvocation === true && draft.message.settled !== true)) {
      remaining.push(draft);
      continue;
    }
    const linked = available.findIndex((chat) => chat.draftKey === draft.draftKey);
    if (linked !== -1) {
      matches.push({ chat: available.splice(linked, 1)[0], draft });
      continue;
    }
    if (draft.sessionId !== undefined) {
      const exact = available.findIndex((chat) => chatIdOf(chat) === draft.sessionId);
      if (exact === -1) remaining.push(draft);
      else matches.push({ chat: available.splice(exact, 1)[0], draft });
      continue;
    }
    // A tab that reloaded before Eve returned its session id waits for the
    // runtime-linked draft key. Owner, project and timestamps are not unique
    // when another tab starts a chat at the same time.
    remaining.push(draft);
  }
  return { matches, remaining };
}

function draftChat(): OpenChat {
  return { key: `draft-${crypto.randomUUID()}`, sessionId: null };
}

function unsentDraftStorageKey(scope: string): string {
  return `${UNSENT_DRAFT_KEY_PREFIX}${scope}`;
}

function forgetUnsentDraft(scope: string, draftKey: string): void {
  if (typeof window === "undefined") return;
  const storageKey = unsentDraftStorageKey(scope);
  if (window.sessionStorage.getItem(storageKey) === draftKey) {
    window.sessionStorage.removeItem(storageKey);
  }
}

function savedUnsentDraft(scope: string): OpenChat | null {
  if (typeof window === "undefined") return null;
  const storageKey = unsentDraftStorageKey(scope);
  const draftKey = window.sessionStorage.getItem(storageKey);
  if (draftKey === null || !draftKey.startsWith("draft-")) {
    window.sessionStorage.removeItem(storageKey);
    return null;
  }
  if (readPendingChatMessage(draftKey) !== null) return null;
  if ((window.sessionStorage.getItem(`console-draft:${draftKey}`) ?? "").length > 0
    || window.sessionStorage.getItem(`console-draft-images:${draftKey}`) !== null
    || ["saved", "unsaved"].includes(window.sessionStorage.getItem(`console-file-draft:${draftKey}`) ?? "")) {
    return { key: draftKey, sessionId: null };
  }
  window.sessionStorage.removeItem(storageKey);
  return null;
}

function retryFileAttachment(file: File): Promise<ComposerAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string"
      ? resolve({ filename: file.name, mediaType: file.type, url: reader.result })
      : reject(new Error("image conversion failed"));
    reader.onerror = () => reject(reader.error ?? new Error("image conversion failed"));
    reader.readAsDataURL(file);
  });
}

/** The pane reads, plus channel data loaded for Plugins, each ordered by kind. */
type PaneRead =
  | "connections"
  | "channels"
  | "skills"
  | "instructions"
  | "model"
  | "automations"
  | "billing"
  | "organization"
  | "setup";

export interface ConsoleAppProps {
  /** The chat the address asked for, so a shared link opens that chat. */
  initialChatId?: string;
  /** The pane named by an addressable console route. */
  initialView?: Exclude<ConsoleView, "chats">;
  /** The specific automation addressed by an automation route. */
  initialAutomationId?: string;
  /** The sub-tab named by a subscription route. */
  initialSubscriptionSubTab?: SubscriptionSubTab;
}

export function ConsoleApp({
  initialChatId,
  initialView,
  initialAutomationId,
  initialSubscriptionSubTab
}: ConsoleAppProps = {}) {
  const signOut = useIdentitySignOut();
  const { getToken: clerkGetToken, orgId: clerkOrgId, userId, orgRole } = useIdentityAuth();
  const getToken = useMemo(() => previewSessionToken(clerkGetToken), [clerkGetToken]);
  useEffect(() => watchPreviewAutomationTick(getToken, clerkOrgId, userId), [getToken, clerkOrgId, userId]);
  const tenantKey = clerkOrgId ?? userId ?? "signed-out";
  const transcriptOwner = useMemo(() => clerkOrgId && userId ? { orgId: clerkOrgId, userId } : undefined, [clerkOrgId, userId]);
  const transcriptOwnerRef = useRef(transcriptOwner);
  transcriptOwnerRef.current = transcriptOwner;
  useEffect(() => { forgetTranscriptCache(); }, []);
  // Bound before the state below reads from it. Idempotent, so React may
  // render this twice; inert while either half of the identity is missing.
  setQueryCacheScope(queryCacheScopeFor(clerkOrgId, userId));
  bindQueryCacheRole(orgRole);
  const unsentDraftScope = `${userId ?? "signed-out"}:${clerkOrgId ?? "personal"}`;
  const noticeDismissalScope = freePlanNoticeScope(userId, clerkOrgId);
  const draftOwnerRef = useRef(userId ? { orgId: tenantKey, userId } : undefined);
  if (draftOwnerRef.current?.orgId !== tenantKey || draftOwnerRef.current?.userId !== userId) {
    draftOwnerRef.current = userId ? { orgId: tenantKey, userId } : undefined;
  }
  const draftHandoffs = useRef(new Set<string>());
  const tenantKeyRef = useRef(tenantKey);
  tenantKeyRef.current = tenantKey;
  const unsentDraftScopeRef = useRef(unsentDraftScope);
  unsentDraftScopeRef.current = unsentDraftScope;
  const [, setNoticeDismissalVersion] = useState(0);
  const onDismissNotice = useCallback((kind: FreePlanNotice["kind"]) => {
    dismissFreePlanNotice(noticeDismissalScope, kind);
    setNoticeDismissalVersion((version) => version + 1);
  }, [noticeDismissalScope]);
  const [view, setView] = useState<ConsoleView>(() => {
    if (initialView) return initialView;
    if (typeof window !== "undefined") {
      const pathView = consoleViewForPath(window.location.pathname);
      if (pathView) return pathView;
    }
    return "chats";
  });
  const viewRef = useRef<ConsoleView>(view);
  const [loadingNewChat] = useState(() => typeof window !== "undefined" && initialChatId === undefined && opensNewChat());
  const [selectedAutomationId, setSelectedAutomationId] = useState<string | null>(initialAutomationId ?? null);
  const [automationTab, setAutomationTab] = useState<AutomationTab>(currentAutomationTab);
  /**
   * Which of the selected agent's own pages is open, or null for its
   * conversation. Each has its own address, so a reload lands on it.
   */
  const [agentSection, setAgentSection] = useState<AutomationTab | null>(() =>
    typeof window !== "undefined" && typeof automationIdForPath(window.location.pathname) === "string"
      ? addressedAutomationTab()
      : null
  );
  const [automationConversation, setAutomationConversation] = useState<{
    tenant: string; agentId: string; sessionId: string; runAt?: string;
  } | null>(null);
  const initialRunsRead = useRef<{ tenant: string; id: string; page: Promise<AgentRunPage> } | null>(null);
  useEffect(() => {
    if (view !== "automations" || selectedAutomationId !== initialAutomationId) initialRunsRead.current = null;
  }, [initialAutomationId, selectedAutomationId, view]);
  useEffect(() => {
    if (!initialAutomationId || initialAutomationId === "new" || initialAutomationId === AUTOMATION_DIRECTORY_PATH_ID) return;
    if (initialRunsRead.current?.tenant === tenantKey && initialRunsRead.current.id === initialAutomationId) return;
    const page = listAgentRuns(initialAutomationId);
    void page.catch(() => undefined);
    initialRunsRead.current = {
      tenant: tenantKey,
      id: initialAutomationId,
      page,
    };
  }, [initialAutomationId, tenantKey]);
  // The selected visibility and the rows it describes are one presentation.
  // Keeping them in separate state lets React paint "My chats" over an
  // All-chats response (or the reverse) while the replacement request is in
  // flight.
  const [chatList, setChatList] = useState<{ view: ChatListView; chats: ChatSummary[] }>({
    view: "mine",
    chats: []
  });
  const chatListRef = useRef(chatList);
  chatListRef.current = chatList;
  const { view: chatView, chats } = chatList;
  const chatsRef = useRef<ChatSummary[]>([]);
  const chatListCache = useRef<Partial<Record<ChatListView, { chats: ChatSummary[]; storedAt: number }>>>({});
  const [allChatOwners, setAllChatOwners] = useState<ChatSummary[]>([]);
  // True once a chat list has come from the network rather than the reload cache.
  const [chatListFresh, setChatListFresh] = useState(false);
  // How many rows each view reads, grown a page at a time as the person
  // scrolls down, so later refreshes keep the older chats already shown.
  const [chatListLimits, setChatListLimits] = useState<Record<ChatListView, number>>({
    mine: CHAT_LIST_PAGE_SIZE,
    all: CHAT_LIST_PAGE_SIZE
  });
  const chatListLimitsRef = useRef(chatListLimits);
  const loadingMoreChats = useRef<Record<ChatListView, boolean>>({ mine: false, all: false });
  const allChatsPrefetchedForTenant = useRef<string | null>(null);
  const allChatsPrefetch = useRef<{ tenant: string; promise: Promise<ChatSummary[]> } | null>(null);
  const chatListReads = useRef(new ModelAccountLoadSequence());
  const publishedTerminalStream = useRef<{ sessionId: string; streamIndex: number; turnId?: string } | null>(null);
  const refreshTerminalTranscriptRef = useRef<((activity: ChatTerminalActivity) => void) | null>(null);
  const delayedChatRefreshes = useRef(new Map<number, number>());
  const [pendingDraftChats, setPendingDraftChats] = useState<PendingDraftChat[]>(() =>
    recoverPendingDraftChats(tenantKey)
  );
  const [retrySubmission, setRetrySubmission] = useState<{
    draftKey: string;
    text: string;
    attachments: readonly (ComposerAttachment | File)[];
    error?: string;
  } | null>(null);
  const retrySubmissionRef = useRef(retrySubmission);
  retrySubmissionRef.current = retrySubmission;
  const retryPersistRevision = useRef(0);
  const retryFileConversions = useRef(new WeakMap<File, Promise<ComposerAttachment>>());
  const pendingDraftChatsRef = useRef(pendingDraftChats);
  pendingDraftChatsRef.current = pendingDraftChats;
  const retiredDraftLanding = useRef(false);
  /** What the sidebar's search field holds; the server answers it. */
  const [search, setSearch] = useState("");
  const searchRef = useRef("");
  const chatViewRef = useRef<ChatListView>("mine");
  const chatAccess = useRef(new Map<string, Pick<ChatSummary, "canManage" | "canContinue">>());
  const chatAccessReads = useRef(new Map<string, Promise<unknown>>());
  const chatOrigins = useRef(new Map<string, ChatOrigin>());
  // A direct URL may open a public channel chat that the current sidebar scope
  // intentionally does not list. Keep its display metadata so the header still
  // names the conversation rather than falling back to the provider location.
  const directChats = useRef(new Map<string, NonNullable<DirectChatBootstrap["chat"]>>());
  const openChatIdRef = useRef<string | null>(null);
  const chatOpenPerformance = useRef(new ChatOpenPerformance());
  const chatMetricsRoot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => () => chatOpenPerformance.current.reset(), [tenantKey, userId]);
  const [open, setOpen] = useState<OpenChat | null>(null);
  const draftHandoff = useMemo<{ current: ComposerHandoff | null }>(() => ({ current: null }), [tenantKey, userId, open?.key]);
  /** The first load has opened a chat; anything opened before it would be replaced by it. */
  const startupOpened = open !== null;
  const viewingAutomationConversation = view === "chats"
    && automationConversation?.tenant === tenantKey
    && automationConversation.sessionId === open?.sessionId;
  /**
   * The chat that creates a new agent. It is shown as the New agent page and
   * addressed there rather than as a chat, so creating an agent never leaves
   * Agents.
   */
  const [agentCreation, setAgentCreation] = useState<{ tenant: string; key: string } | null>(null);
  const onNewAgentPageRef = useRef(false);
  const viewingAgentCreation = view === "chats"
    && agentCreation?.tenant === tenantKey
    && agentCreation.key === open?.key;
  const chatVisible = view === "chats";
  const chatVisibleRef = useRef(chatVisible);
  chatVisibleRef.current = chatVisible;
  const openRef = useRef(open);
  openRef.current = open;
  const continuationQueue = useRef(new ChatContinuationQueue(isChatContinuationRecorded));
  const [startedSessionId, setStartedSessionId] = useState<string | null>(null);
  /**
   * A chat whose session died and has been re-keyed onto the fresh session
   * continuing it, so the address and the sidebar highlight follow the chat
   * rather than pointing at the session that is gone.
   */
  const [rolled, setRolled] = useState<{
    from: string;
    to: string;
    /** Sessions retired during this mount, including ones not indexed yet. */
    priorSessionIds: readonly string[];
  } | null>(null);
  const addressedSessionId = open?.sessionId === null || open?.sessionId === undefined
    ? null
    : rolled?.from === open.sessionId
      ? rolled.to
      : open.sessionId;
  const addressedSessionIdRef = useRef<string | null>(addressedSessionId);
  addressedSessionIdRef.current = addressedSessionId;
  const visibleSessionId = addressedSessionId ?? startedSessionId;
  const visibleSessionIdRef = useRef<string | null>(visibleSessionId);
  visibleSessionIdRef.current = visibleSessionId;
  /**
   * The chats this tab has turns running on. The runtime records the same thing
   * durably, which is what a reload and the other tabs read, but it lands a
   * moment after the turn starts: this is so the chats are labelled working from
   * the send itself.
   */
  const [optimisticRunningChats, setOptimisticRunningChats] = useState<ReadonlyMap<string, OptimisticRun>>(
    () => new Map()
  );
  /**
   * What this browser has read of each chat, so the sidebar can dot the ones
   * with activity it has not. Null until the stored record has been read, so
   * the first list does not flash every chat as news.
   */
  const [seenChats, setSeenChats] = useState<SeenChats | null>(null);
  /** True when there is no stored record: the first list seeds it as all seen. */
  const seenNeedsSeed = useRef(false);
  const [hydration, setHydrationState] = useState<ChatHydration | null>(null);
  const [replayOpening, dispatchReplayOpening] = useReducer(replayOpeningReducer, { pending: false, revalidatingCache: false });
  const initialReplayPending = replayOpening.pending;
  const revalidatingCachedTurn = replayOpening.revalidatingCache;
  const replayOpeningRef = useRef(replayOpening);
  replayOpeningRef.current = replayOpening;
  const setInitialReplayPending = useCallback((pending: boolean) => dispatchReplayOpening({ type: "pending", pending }), []);
  const hydrationRef = useRef<ChatHydration | null>(null);
  const earlierReplayRead = useRef<AbortController | null>(null);
  const [earlierReplayLoading, setEarlierReplayLoading] = useState<string | null>(null);
  const [earlierReplayError, setEarlierReplayError] = useState<string | null>(null);
  const setHydration = useCallback((value: SetStateAction<ChatHydration | null>) => {
    if (typeof value === "function") {
      setHydrationState((prev) => {
        const next = value(prev);
        hydrationRef.current = next;
        return next;
      });
    } else {
      hydrationRef.current = value;
      setHydrationState(value);
    }
  }, []);
  const [historicalTranscriptState, setHistoricalTranscriptState] = useState<HistoricalTranscriptState | null>(null);
  const [sourceContext, setSourceContext] = useState<{
    key: string;
    context: string | null;
  } | null>(null);
  const historicalTranscriptRef = useRef<HistoricalTranscriptState | null>(null);
  const historicalTranscripts = useRef(new Map<string, HistoricalTranscriptState>());
  const setHistoricalTranscript = useCallback((value: SetStateAction<HistoricalTranscriptState | null>) => {
    if (typeof value === "function") {
      setHistoricalTranscriptState((previous) => {
        const next = value(previous);
        historicalTranscriptRef.current = next;
        return next;
      });
    } else {
      historicalTranscriptRef.current = value;
      setHistoricalTranscriptState(value);
    }
  }, []);
  const storedTranscriptLoad = useRef<StoredTranscriptLoad | null>(null);
  const sessionBootstrap = useRef<AbortController | null>(null);
  const chatNavigationGeneration = useRef(0);
  const initialHistoryRead = useRef<{
    sessionId: string;
    tenantKey: string;
    controller: AbortController;
    /** The chat log's first read. */
    log?: Promise<ChatLogOpenResponse | undefined>;
  } | null>(null);
  /** Each chat's log as this tab last read it, held by chat key and reached by session. */
  const chatLogs = useRef(new ChatLogStore());
  const requestedCurrentProof = useRef(new Set<string>());
  /**
   * Unproven current turns whose proof failed to read or ran past its send
   * hold. Each is kept, not only the newest: a repair still retrying for an
   * earlier turn must not undo the release of the turn that followed it.
   */
  const [overdueCurrentProofs, setOverdueCurrentProofs] = useState<ReadonlySet<string>>(() => new Set());
  const releaseCurrentProofHold = useCallback((proofKey: string) => {
    setOverdueCurrentProofs(held => held.has(proofKey) ? held : new Set(held).add(proofKey));
  }, []);
  const chatLogCurrentAuthority = useRef<{
    sessionId: string; sequence: number; observedAt?: string;
  } | null>(null);
  /** The model context scope the open chat last asked its log transcript to prepare. */
  const chatLogContext = useRef<{ sessionId: string; scope: HistoricalContextScope } | null>(null);
  /** A session the open chat just moved onto, waiting for its first log catch-up. */
  const chatLogFollowsSession = useRef<string | null>(null);
  /**
   * Moves the shell made itself, as `[from, to]`. The workspace reports the
   * session change like a rollover; the server already linked these sessions.
   */
  const shellSessionMoves = useRef(new Set<string>());
  /** Defined below the agent page's effects that use them. */
  const chatLogMoves = useRef<{
    catchUp: () => Promise<boolean>;
    continueInPlace: (agentId: string, from: OpenChat, direct: Awaited<ReturnType<typeof getChatBootstrap>>) => void;
  } | null>(null);
  /** A catch-up asked for while another log read was running. */
  const chatLogCatchUpRequested = useRef(false);
  /** A context fallback asked for while another log read was running. */
  const chatLogContextRequested = useRef(false);
  const storedTranscriptLoads = useRef(new HistoricalTranscriptLoadSequence());
  const terminalActivityRefresh = useRef(0);
  const cancelStoredTranscriptLoad = useCallback(() => {
    storedTranscriptLoad.current?.controller.abort();
    storedTranscriptLoad.current = null;
    storedTranscriptLoads.current.invalidate();
  }, []);
  useEffect(() => () => cancelStoredTranscriptLoad(), [cancelStoredTranscriptLoad]);
  const previousTranscriptOwner = useRef(transcriptOwner);
  useLayoutEffect(() => {
    if (previousTranscriptOwner.current === transcriptOwner) return;
    previousTranscriptOwner.current = transcriptOwner;
    cancelStoredTranscriptLoad();
    historicalTranscripts.current.clear();
    chatLogs.current.clear();
    setHistoricalTranscript(null);
    chatAccess.current.clear();
    chatAccessReads.current.clear();
  }, [cancelStoredTranscriptLoad, setHistoricalTranscript, transcriptOwner]);
  /** Set when a chat's replay failed, so the console offers a way out of it. */
  const [hydrationError, setHydrationError] = useState<string | null>(null);
  // Replay and saved-history readers share one terminal auth boundary. A
  // failed quiet refresh must not keep an accepted turn reconnecting forever.
  const [readAuthFailure, setReadAuthFailure] = useState<{ scope: string; message: string } | null>(null);
  const readAuthFailureRef = useRef(readAuthFailure);
  const stopReadForAuth = useCallback((sessionId: string, cause: unknown): boolean => {
    if (!terminalChatReadAuthError(cause) || visibleSessionIdRef.current !== sessionId || tenantKeyRef.current !== tenantKey) return false;
    const failure = { scope: JSON.stringify([tenantKey, sessionId]), message: messageFor(cause) };
    readAuthFailureRef.current = failure;
    setReadAuthFailure(failure);
    cancelStoredTranscriptLoad();
    return true;
  }, [cancelStoredTranscriptLoad, tenantKey]);
  const retryReadAuth = useCallback(() => {
    readAuthFailureRef.current = null;
    setReadAuthFailure(null);
  }, []);
  /** Counts replays and follows that failed while their transcript stayed on screen. */
  const [failedReplays, setFailedReplays] = useState(0);
  /** Bumped by "Try again", to run the replay below a second time. */
  const [attempt, setAttempt] = useState(0);
  /** Replaces a retired session's workspace when the chat rolls over. */
  const [generation, setGeneration] = useState(0);
  const [executionGeneration, setExecutionGeneration] = useState(0);
  const workspaceSeedCursorRef = useRef("");
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connectionsLoaded, setConnectionsLoaded] = useState(false);
  /** The held inventory was dropped by a change made elsewhere, so it is no answer until the next read. */
  const [inventoryStale, setInventoryStale] = useState(false);
  // Each pane starts from the last answer its read returned, when there is
  // one, and the read that follows replaces it. The reads themselves keep the
  // cache in `console-api`; nothing here writes it except a write's own reply.
  const [cachedConnections] = useState(() => peekQuery<ConnectionsResponse>(["connections"]));
  const [external, setExternal] = useState<ExternalInventory>(() => cachedConnections?.external ?? { status: "not_configured" });
  // Only an inventory read in this session for the current workspace may stand
  // in for a failed refresh; the cached first paint above is a paint, not proof.
  /**
   * The accounts this session last read or wrote for a workspace, with the
   * cached answer they came from. The cache drops that answer when anything,
   * here or in a chat, changes a connection, and holds a newer one when another
   * view re-read them, so Plugins follows it instead of a stale copy.
   */
  const verifiedExternalRef = useRef<{
    tenantKey: string;
    inventory: ExternalInventory;
    answer: ConnectionsResponse | undefined;
    /** When `answer` was read; a write that patches one field into it keeps that age. */
    answerAt: number;
    /** `accountChangeCount()` when this inventory was read or written. */
    accountChanges: number;
  } | null>(null);
  /**
   * The cached answer this page first painted, with when it was read, for a
   * write that lands before any read. A patch of it keeps that age, so a reload
   * still treats its other fields as the old paint they are.
   */
  const firstPaintConnectionsRef = useRef(cachedConnections === undefined ? null : {
    tenantKey,
    answer: cachedConnections,
    at: Date.now() - (queryAgeMs(["connections"]) ?? 0)
  });
  /** `accountChangeCount()` when the accounts on screen were read; a chat sign-in since makes them stale. */
  const shownAccountChangesRef = useRef(accountChangeCount());
  /** The cache generation this render belongs to; a write begun under another sign-in is dropped. */
  const cacheEpoch = queryCacheEpoch();
  const [githubConnection, setGitHubConnection] = useState<GitHubConnectionSummary | null>(() => cachedConnections?.github ?? null);
  /** Whether this person may change the workspace's rules over its plugins. */
  const [canManageRules, setCanManageRules] = useState(() => cachedConnections?.canManage ?? false);
  const [cachedSkills] = useState(() => peekQuery<Awaited<ReturnType<typeof listSkills>>>(["skills"]));
  const [skills, setSkills] = useState<Skill[]>(() => cachedSkills?.skills ?? []);
  const [skillLimits, setSkillLimits] = useState<SkillLimits>(() => cachedSkills?.limits ?? { description: 300, markdown: 20_000 });
  const [skillsPermissions, setSkillsPermissions] = useState<OrgConfigPermissions>(() =>
    cachedSkills === undefined ? { canManage: true } : { canManage: cachedSkills.canManage, readOnlyReason: cachedSkills.readOnlyReason }
  );
  const [instructions, setInstructions] = useState<OrgInstructions>(() =>
    peekQuery<OrgInstructions>(["instructions"]) ?? { markdown: "", revision: 0, tokens: 0, tokenBudget: 4_000, limit: 20_000, canManage: true }
  );
  const [channels, setChannels] = useState<Channel[]>(() => peekQuery<Channel[]>(["channels"]) ?? []);
  const [cachedAutomations] = useState(() => peekQuery<Agent[]>(["agents"]));
  const [automations, setAutomations] = useState<Agent[]>(() => cachedAutomations ?? []);
  const [automationsLoaded, setAutomationsLoaded] = useState(cachedAutomations !== undefined);
  const pluginsNeedingAttention = useMemo(() => agentReconnectAccounts(automations), [automations]);
  const [automationsListError, setAutomationsListError] = useState<string | null>(null);
  const [automationsRetry, setAutomationsRetry] = useState(0);
  const [cachedSetup] = useState(() => peekQuery<SetupStatus>(["setup"]));
  const [setup, setSetup] = useState<SetupStatus | null>(() => cachedSetup ?? null);
  const [setupLoaded, setSetupLoaded] = useState(cachedSetup !== undefined);
  /** Tells the sidebar's independently loaded card that an action changed setup. */
  const [setupRefresh, setSetupRefresh] = useState(0);
  const [claimingSetupStepId, setClaimingSetupStepId] = useState<SetupStepId | null>(null);
  const [connectionSetupIntent, setConnectionSetupIntent] = useState<SetupConnectionIntent | null>(null);
  const [model, setModel] = useState<ModelInfo | null>(() => peekQuery<ModelInfo>(["model"]) ?? null);
  // The Models roster is read with its connections; every other view reads
  // the lighter account, so each starts from the answer its own read gave.
  const [cachedModelAccount] = useState(() => peekQuery<ModelAccount>(["model-account", initialView === "models"]));
  const [modelAccount, setModelAccount] = useState<ModelAccount | null>(() => cachedModelAccount ?? null);
  const [modelAccountLoaded, setModelAccountLoaded] = useState(cachedModelAccount !== undefined);
  const [billing, setBilling] = useState<BillingState | null>(null);
  /**
   * The org's members and invitations, read when that pane is opened rather
   * than beside the chat: it is a round trip to clerk that nothing outside the
   * pane needs.
   */
  const [organization, setOrganization] = useState<OrgDirectory | null>(() => peekQuery<OrgDirectory>(["organization"]) ?? null);
  const [billingOutcome, setBillingOutcome] = useState<"success" | null>(null);
  const [subscriptionSubTab, setSubscriptionSubTab] = useState<SubscriptionSubTab>(() => {
    if (initialSubscriptionSubTab) return initialSubscriptionSubTab;
    if (typeof window !== "undefined") {
      return subscriptionSubTabForPath(window.location.pathname);
    }
    return "overview";
  });

  const selectSubscriptionSubTab = useCallback((subTab: SubscriptionSubTab) => {
    setSubscriptionSubTab(subTab);
    const path = pathForSubscriptionSubTab(subTab);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, []);
  const [sidebarHidden, setSidebarHidden] = useState(() => {
    if (typeof window !== "undefined") {
      return window.innerWidth <= 768;
    }
    return false;
  });
  const [error, setError] = useState<string | null>(null);

  // App logos are found once, in the background, while the console loads, so
  // Plugins and chat cards show them straight away instead of each fetching its own.
  useEffect(() => preloadIntegrationLogos(Object.values(officialIntegrationAddresses)), []);

  useEffect(() => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) {
      setSidebarHidden(true);
    }
  }, []);
  /** A pane read's own failure, kept apart from the chat's so neither hides the other. */
  const [paneError, setPaneError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<SessionError | null>(null);
  const [installOutcome, setInstallOutcome] = useState<string | null>(null);
  /** The pane the url asked for, kept until the first chat has opened over it. */
  const landing = useRef<ConsoleView | null>(initialView ?? null);
  /**
   * Chats already replayed in this tab, kept so reopening one is a short read
   * from where it left off rather than its whole event stream again: eve's
   * stream is append-only, and most of what a reopened chat holds is what this
   * tab has already read once.
   */
  const replays = useRef(new Map<string, ChatHydration>());
  /**
   * Every opening claims a fresh number. It invalidates a replay immediately,
   * before React has run the previous effect's cleanup, so a late response can
   * never replace the chat a person selected most recently.
   */
  const replayGeneration = useRef(0);
  /** Failed or still-live status probes back off per chat instead of piling up. */
  const statusRepairBackoff = useRef(new Map<string, { sequence: number; failures: number; nextAt: number }>());
  /**
   * A waiting row the durable stream itself proved is a settled answer, not a
   * live turn: the turn at this sequence ended blocked on an unanswered card.
   * Nothing can change that row but a new turn, so it is probed once instead of
   * on every poll. The entry is keyed to the sequence so a fresh turn clears
   * it without bookkeeping.
   */
  const statusRepairWaiting = useRef(new Map<string, number>());
  /** Only one bounded repair batch may own Eve streams at a time. */
  const statusRepairInFlight = useRef(false);
  /** Lets a completed batch distinguish a rerender from a real unmount. */
  const statusRepairMounted = useRef(false);
  const paneReads = useRef<Record<PaneRead, number>>({
    connections: 0,
    channels: 0,
    skills: 0,
    instructions: 0,
    model: 0,
    automations: 0,
    billing: 0,
    organization: 0,
    setup: 0
  });
  const modelAccountReads = useRef(new ModelAccountLoadSequence());
  /**
   * Model writes queue behind each other, because two clicks are two upserts of
   * the same row: sent in parallel they can be stored in the other order and
   * leave the picker showing a model the next turn would not run on.
   */
  const modelWrites = useRef<Promise<unknown>>(Promise.resolve());
  /** The latest member choice wins over an earlier queued write, never a read. */
  const modelChoiceWrite = useRef(0);
  /**
   * Why the last pick did not get stored, held until a send has been told. A
   * failed write leaves the stored model as it was, so a turn released on a
   * resolved queue would run on the model this member just moved away from.
   * `shown` is whether the picker was put back to the stored model: until it
   * has been, the failure is told to every send rather than only the first,
   * because a retry would otherwise run on a model the picker is not naming.
   */
  const modelWriteFailure = useRef<{ message: string; shown: boolean } | null>(null);
  /** The last model the server told us it had stored, to fall back on. */
  const storedModel = useRef<ModelInfo | null>(model);

  /**
   * Claims a pane's read and hands back whether it is still the latest one.
   * The reads that load beside the chat and the read that opening a pane makes
   * are the same routes at overlapping times, so without this the slower of
   * the two lands last and leaves the pane on whichever answer is older.
   */
  const claimPaneRead = useCallback((pane: PaneRead) => {
    const claimed = ++paneReads.current[pane];
    return () => claimed === paneReads.current[pane];
  }, []);

  const { showToast } = useToast();
  const initialSetupRecorded = useRef(false);
  /**
   * The Setup steps Getting started will celebrate with its own win card.
   * Setup's toast stays quiet for those, rather than saying the same thing
   * twice, and still announces any step finished some other way.
   */
  const tourCelebratesRef = useRef<ReadonlySet<SetupStepId>>(new Set());
  const onTourCelebratesChange = useCallback((steps: ReadonlySet<SetupStepId>) => {
    tourCelebratesRef.current = steps;
  }, []);
  /** The pages whose Getting started tip the person has not seen yet: their sidebar rows carry a dot. */
  const [tourUnseenViews, setTourUnseenViews] = useState<ReadonlySet<ConsoleView>>(() => new Set());
  // Setup's restart button counts up; the tour starts over each time it does.
  const [tourRestartRequest, setTourRestartRequest] = useState(0);
  const restartTour = useCallback(() => setTourRestartRequest((count) => count + 1), []);
  const completedStepsRef = useRef<Set<SetupStepId>>(new Set());

  const triggerSetupRefresh = useCallback(() => {
    setSetupRefresh((current) => current + 1);
  }, []);

  /**
   * Chat activity only moves Setup while a chat step is still open. Reading
   * Setup asks Clerk for the member directory, so refreshing it after every
   * message would spend the organization's Clerk rate limit on reads that can
   * no longer change anything.
   */
  const setupRef = useRef<SetupStatus | null>(null);
  useEffect(() => {
    setupRef.current = setup;
  }, [setup]);
  const triggerChatSetupRefresh = useCallback(() => {
    const current = setupRef.current;
    const chatStepOpen = current === null || current.groups.some((group) =>
      group.steps.some((step) => step.destination === "chats" && !step.complete));
    if (chatStepOpen) triggerSetupRefresh();
  }, [triggerSetupRefresh]);

  const refreshSetup = useCallback(async () => {
    const fresh = claimPaneRead("setup");
    try {
      const next = await getSetup();
      if (!fresh()) return null;
      setSetup(next);
      return next;
    } catch (cause) {
      if (!fresh()) return null;
      throw cause;
    } finally {
      if (fresh()) setSetupLoaded(true);
    }
  }, [claimPaneRead]);

  useEffect(() => {
    if (setupRefresh === 0) return;
    void refreshSetup().catch(() => undefined);
  }, [refreshSetup, setupRefresh]);

  useEffect(() => {
    if (setup === null) return;
    const currentCompleted = new Set(
      setup.groups.flatMap((group) => group.steps).filter((step) => step.complete).map((step) => step.id)
    );
    if (!initialSetupRecorded.current) {
      initialSetupRecorded.current = true;
      completedStepsRef.current = currentCompleted;
      return;
    }
    const newlyCompleted = setup.groups
      .flatMap((group) => group.steps)
      .filter((step) => step.complete && !completedStepsRef.current.has(step.id));

    for (const step of newlyCompleted) {
      completedStepsRef.current.add(step.id);
      const remaining = setup.total - setup.completed;
      const earned = step.reward === null ? "" : `You earned ${step.reward.label} • `;
      const remainingText = remaining === 1 ? "1 step remaining" : `${remaining} steps remaining`;
      if (!tourCelebratesRef.current.has(step.id)) showToast(`Completed: ${step.title}! ${earned}${remainingText}`, "success");
    }
  }, [setup, showToast]);

  /**
   * A write returns Executor's fresh inventory. Invalidate every older read
   * before showing it, so a request that began before the write cannot restore
   * a removed account or an earlier set of rules when it eventually lands.
   */
  /**
   * A write already dropped the cached accounts answer, so store the one it
   * returned: the freshest held answer for this workspace with `patch` laid
   * over it. The patch keeps that answer's age, never a fresh one, so its
   * other fields are not passed off as just read.
   */
  const persistConnectionsPatch = useCallback((patch: Partial<ConnectionsResponse>) => {
    const held = peekQuery<ConnectionsResponse>(["connections"]);
    const verified = verifiedExternalRef.current;
    const firstPaint = firstPaintConnectionsRef.current;
    const base = held !== undefined
      ? { answer: held, at: Date.now() - (queryAgeMs(["connections"]) ?? 0) }
      : verified?.tenantKey === tenantKey && verified.answer !== undefined
        ? { answer: verified.answer, at: verified.answerAt }
        : firstPaint?.tenantKey === tenantKey
          ? { answer: firstPaint.answer, at: firstPaint.at }
          : undefined;
    if (base === undefined) return { answer: undefined, at: Date.now() };
    const answer = { ...base.answer, ...patch };
    writeQuery(["connections"], answer, { persist: true, epoch: cacheEpoch, storedAt: base.at });
    return { answer, at: base.at };
  }, [tenantKey, cacheEpoch]);

  // A write that began under another sign-in still holds that sign-in's commit,
  // which drops its answer instead of showing or caching it for this one.
  const commitExternal = useCallback((next: ExternalInventory) => {
    if (tenantKeyRef.current !== tenantKey || queryCacheEpoch() !== cacheEpoch) return;
    paneReads.current.connections += 1;
    setExternal(next);
    const { answer, at } = persistConnectionsPatch({ external: next });
    const changes = accountChangeCount();
    verifiedExternalRef.current = { tenantKey, inventory: next, answer, answerAt: at, accountChanges: changes };
    shownAccountChangesRef.current = changes;
    setConnectionsLoaded(true);
    triggerSetupRefresh();
  }, [tenantKey, cacheEpoch, persistConnectionsPatch, triggerSetupRefresh]);

  /** A channel write wins over every read that began before it. */
  const commitSlack = useCallback((next: Channel) => {
    paneReads.current.channels += 1;
    setChannels((current) => current.map((channel) => channel.id === "slack" ? next : channel));
    triggerSetupRefresh();
  }, [triggerSetupRefresh]);

  const commitAutomations = useCallback((next: SetStateAction<Agent[]>) => {
    paneReads.current.automations += 1;
    setAutomations(next);
    triggerSetupRefresh();
  }, [triggerSetupRefresh]);

  const commitGitHubConnection = useCallback((next: GitHubConnectionSummary | null) => {
    if (tenantKeyRef.current !== tenantKey || queryCacheEpoch() !== cacheEpoch) return;
    setGitHubConnection(next);
    const { answer, at } = persistConnectionsPatch({ github: next });
    const verified = verifiedExternalRef.current;
    if (verified?.tenantKey === tenantKey && answer !== undefined) verifiedExternalRef.current = { ...verified, answer, answerAt: at };
    triggerSetupRefresh();
  }, [tenantKey, cacheEpoch, persistConnectionsPatch, triggerSetupRefresh]);

  const refreshBilling = useCallback(async () => {
    const fresh = claimPaneRead("billing");
    const next = await getBilling();
    if (fresh()) setBilling(next);
    return next;
  }, [claimPaneRead]);

  const refreshBillingQuietly = useCallback(() => {
    void refreshBilling().catch(() => undefined);
  }, [refreshBilling]);

  // Billing and the org directory answer differently for a manager, so a role
  // change in the same workspace drops them rather than showing the other
  // role's invoices or invitations. The role starts as the one the cache was
  // stored under, so a reload that painted from it before Clerk knew the role
  // still drops them once it does.
  const dataRole = useRef(peekQuery<string>(["cache-role"]) ?? orgRole);
  useEffect(() => {
    if (orgRole === null || dataRole.current === orgRole) return;
    const known = dataRole.current !== null;
    dataRole.current = orgRole;
    if (!known) return;
    setBilling(null);
    refreshBillingQuietly();
    setOrganization(null);
    let live = true;
    const freshOrganization = claimPaneRead("organization");
    void getOrganization().then(next => { if (live && freshOrganization()) setOrganization(next); }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [orgRole, refreshBillingQuietly, claimPaneRead]);

  const claimSetupReward = useCallback(async (stepId: SetupStepId) => {
    setClaimingSetupStepId(stepId);
    setPaneError(null);
    try {
      const next = await claimSetup(stepId);
      setSetup(next);
      setSetupLoaded(true);
      refreshBillingQuietly();
    } finally {
      // A failed claim is rethrown so the Setup pane can undo its claiming
      // state and say so, instead of celebrating a reward that was never paid.
      setClaimingSetupStepId(null);
    }
  }, [refreshBillingQuietly]);

  const refreshModelChoice = useCallback(async () => {
    const fresh = claimPaneRead("model");
    const loaded = await getModel();
    if (fresh()) {
      storedModel.current = loaded;
      setModel(loaded);
    }
    return loaded;
  }, [claimPaneRead]);

  // Focus/online refreshes must not replace the visible Models roster with
  // the lightweight account response. Other views still use the cheaper read.
  const refreshModelAccount = useCallback(async (includeConnections = viewRef.current === "models") => {
    const request = modelAccountReads.current.begin();
    const next = await getModelAccount(includeConnections);
    if (modelAccountReads.current.isCurrent(request)) {
      setModelAccount((current) => sameModelAccount(current, next) ? current : next);
      setModelAccountLoaded(true);
      void refreshModelChoice().catch(() => undefined);
    }
    return next;
  }, [refreshModelChoice]);

  const commitModelAccount = useCallback((next: ModelAccount) => {
    modelAccountReads.current.invalidate();
    setModelAccount((current) => sameModelAccount(current, next) ? current : next);
    setModelAccountLoaded(true);
    // The account route and the chat picker describe the same saved model
    // choice. Refresh the picker after an account change so it cannot keep
    // naming the model that was selected before this dialog opened.
    void refreshModelChoice().catch(() => undefined);
    // Connecting a model account completes a Setup step, so Setup and the
    // Getting started journey hear about it rather than wait for a reload.
    triggerSetupRefresh();
  }, [refreshModelChoice, triggerSetupRefresh]);

  /**
   * "Add to slack" leaves through slack and comes back to the console, so what
   * happened to the install is in the url and nowhere else. Read it once, show
   * it on the pane it belongs to, then clean the url so a refresh is not the
   * same news again.
   */
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const wanted = params.get("view");
    const outcome = installOutcomeOf(params);
    const paid = params.get("billing") === "success" ? "success" : null;
    if (wanted === null && outcome === null && paid === null) return;
    if (isConsoleView(wanted)) landing.current = wanted;
    setInstallOutcome(outcome);
    setBillingOutcome(paid);
    const canonicalPath = isConsoleView(wanted) && wanted !== "chats" ? pathForConsoleView(wanted) : window.location.pathname;
    window.history.replaceState(null, "", canonicalPath);
  }, []);

  const deliveryPendingKeysRef = useRef(new Set<string>());
  const [deliveryRevision, setDeliveryRevision] = useState(0);
  const queuePreparingKeysRef = useRef(new Set<string>());
  const deferredDraftRejections = useRef(new Map<string, {
    scope: string;
    args: Parameters<NonNullable<WorkspaceProps["onSendRejected"]>>;
  }>());
  const [queuePreparationRevision, setQueuePreparationRevision] = useState(0);
  const locallyRunningWorkspacesRef = useRef(new Map<string, { sessionId: string; sequence?: number }>());
  const activeWorkspaceNodeRef = useRef<{ key: string; node: ReactElement<{ hidden?: boolean; "aria-hidden"?: boolean; style?: CSSProperties }> } | null>(null);
  const [backgroundDeliveries, setBackgroundDeliveries] = useState<ReadonlyMap<string, ReactElement<{ hidden?: boolean; "aria-hidden"?: boolean; style?: CSSProperties }>>>(
    () => new Map()
  );
  /** Where settings' Back goes: the last place outside settings, or chats when settings was the landing. */
  const returnViewRef = useRef<ConsoleView>("chats");
  // The empty chat a settings landing opens behind its page, so Back returns
  // to the remembered chat instead.
  const landingPlaceholderRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isSettingsView(view)) returnViewRef.current = view;
  }, [view]);

  /** A subscription tab, when given, opens billing on it in the same history entry. */
  const selectView = useCallback((next: ConsoleView, subTab?: SubscriptionSubTab) => {
    landing.current = null;
    if (next === "chats" && viewRef.current !== "chats") {
      const sessionId = activeChatSession(open?.sessionId ?? null, startedSessionId, rolled);
      const path = sessionId === null ? "/" : `/chats/${encodeURIComponent(sessionId)}`;
      if (window.location.pathname !== path) window.history.pushState(null, "", path);
    }
    viewRef.current = next;
    setView(next);
    if (next === "chats") return;
    if (subTab !== undefined) setSubscriptionSubTab(subTab);
    const path = next === "billing" ? pathForSubscriptionSubTab(subTab ?? subscriptionSubTab) : pathForConsoleView(next);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, [open?.sessionId, rolled, startedSessionId, subscriptionSubTab]);

  useEffect(() => {
    const sessionId = addressedSessionIdRef.current;
    if (chatVisible) {
      const current = historicalTranscriptRef.current;
      if (sessionId !== null && sessionId !== undefined
        && current?.phase === "cancelled") {
        setHistoricalTranscript(current.sessionId === sessionId && current.tenantKey === tenantKey
          ? restartHistoricalTranscript(current)
          : initialHistoricalTranscript(sessionId, tenantKey));
      }
      return;
    }
    cancelStoredTranscriptLoad();
    setHistoricalTranscript((current) => current === null ? null : cancelHistoricalTranscript(current));
  }, [cancelStoredTranscriptLoad, chatVisible, open?.sessionId, rolled, setHistoricalTranscript, tenantKey]);

  /** A paid checkout's signed callback can arrive just after the redirect home. */
  useEffect(() => {
    if (billingOutcome !== "success") return;
    let active = true;
    const timers = [0, 1_000, 2_500, 5_000].map((delay) => window.setTimeout(() => {
      if (active) void refreshBilling().catch(() => undefined);
    }, delay));
    return () => { active = false; timers.forEach((timer) => window.clearTimeout(timer)); };
  }, [billingOutcome, refreshBilling]);

  const paneStateTenant = useRef(tenantKey);
  useEffect(() => {
    chatListCache.current = {};
    chatListLimitsRef.current = { mine: CHAT_LIST_PAGE_SIZE, all: CHAT_LIST_PAGE_SIZE };
    setChatListLimits(chatListLimitsRef.current);
    loadingMoreChats.current = { mine: false, all: false };
    chatOrigins.current.clear();
    directChats.current.clear();
    setAllChatOwners([]);
    allChatsPrefetchedForTenant.current = null;
    allChatsPrefetch.current = null;
    retiredDraftLanding.current = false;
    const restored = recoverPendingDraftChats(tenantKey);
    pendingDraftChatsRef.current = restored;
    setPendingDraftChats(restored);
    // Preserve the cached initial paint, including Strict Mode effect replay.
    if (paneStateTenant.current === tenantKey) return;
    paneStateTenant.current = tenantKey;
    modelAccountReads.current.invalidate();
    setModelAccount(null);
    setModelAccountLoaded(false);
    paneReads.current.setup += 1;
    setSetup(null);
    setSetupLoaded(false);
    setClaimingSetupStepId(null);
    setConnectionSetupIntent(null);
    // Another workspace's accounts never stand in for this one's while it is read.
    paneReads.current.connections += 1;
    verifiedExternalRef.current = null;
    firstPaintConnectionsRef.current = null;
    shownAccountChangesRef.current = accountChangeCount();
    setConnections([]);
    setExternal({ status: "not_configured" });
    setGitHubConnection(null);
    setCanManageRules(false);
    setConnectionsLoaded(false);
    setInventoryStale(false);
  }, [tenantKey]);

  const commitChatList = useCallback((requestedView: ChatListView, list: ChatSummary[], includesAllChatOwners = false) => {
    const visibleSessionId = visibleSessionIdRef.current;
    const previousAddressedChat = visibleSessionId === null
      ? undefined
      : chatsRef.current.find((chat) => chatIdOf(chat) === visibleSessionId);
    const nextAddressedChat = visibleSessionId === null
      ? undefined
      : list.find((chat) => chatIdOf(chat) === visibleSessionId);
    const retained = openChatIdRef.current === null ? undefined : chatAccess.current.get(openChatIdRef.current);
    chatAccess.current.clear();
    if (retained !== undefined && openChatIdRef.current !== null) chatAccess.current.set(openChatIdRef.current, retained);
    for (const chat of list) chatAccess.current.set(chatIdOf(chat), chat);
    for (const chat of list) {
      if (chat.origin !== undefined) chatOrigins.current.set(chatIdOf(chat), chat.origin);
    }
    chatsRef.current = list;
    const nextChatList = { view: requestedView, chats: list };
    chatListRef.current = nextChatList;
    if (includesAllChatOwners) setAllChatOwners(list);
    setChatList(nextChatList);
    if (
      visibleSessionId !== null
      && previousAddressedChat !== undefined
      && nextAddressedChat !== undefined
      && nextAddressedChat.status !== "queued"
      && nextAddressedChat.status !== "running"
      && nextAddressedChat.status !== "waiting"
      && (
        nextAddressedChat.runSequence > previousAddressedChat.runSequence
        || previousAddressedChat.status === "queued"
        || previousAddressedChat.status === "running"
        || previousAddressedChat.status === "waiting"
        || (nextAddressedChat.runSequence === previousAddressedChat.runSequence
          && nextAddressedChat.updatedAt !== previousAddressedChat.updatedAt)
      )
    ) {
      refreshTerminalTranscriptRef.current?.({
        sessionId: visibleSessionId,
        tenantKey: tenantKeyRef.current
      });
    }
    setOpen((current) => {
      if (current?.sessionId === null || current?.sessionId === undefined) return current;
      // Recents must not replace an in-flight direct permission/lineage read.
      if (current.status === undefined && current.ignoreReplayCursor !== true) return current;
      const indexed = list.find((chat) => chatIdOf(chat) === current.sessionId);
      if (indexed === undefined || indexed.runSequence <= (current.runSequence ?? -1)) return current;
      return {
        ...current,
        status: indexed.status,
        runSequence: indexed.runSequence,
        // The index has no transcript. When it advances, replay its events
        // instead of remounting the live workspace from a cursor-only snapshot.
        ignoreReplayCursor: true
      };
    });
  }, []);

  /**
   * The list this person last saw paints before the fresh one answers. It
   * goes through the same commit as a fresh list so every map derived from
   * the list agrees with what is on screen, and it runs once: a fresh answer
   * that lists nothing must not be painted over by what came before it.
   */
  const cachedChatsCommitted = useRef(false);
  useEffect(() => {
    if (cachedChatsCommitted.current) return;
    cachedChatsCommitted.current = true;
    const cached = peekQuery<ChatSummary[]>(["chats", "mine", ""]);
    if (cached !== undefined && cached.length > 0 && chatsRef.current.length === 0) commitChatList("mine", cached);
  }, [commitChatList]);

  const prefetchAllChatsAfterMineLoad = useCallback((requestedView: ChatListView, requestedSearch: string) => {
    const tenant = tenantKeyRef.current;
    if (requestedView === "mine" && requestedSearch.trim().length === 0
      && allChatsPrefetchedForTenant.current !== tenant
      && allChatsPrefetch.current?.tenant !== tenant) {
      const startedAt = Date.now();
      const promise = listChats("", "all", chatListLimitsRef.current.all).then((list) => {
        if (tenantKeyRef.current === tenant) {
          // My chats and All chats have separate caches. A newer personal list
          // cannot make this bounded All-chats owner snapshot stale.
          if ((chatListCache.current.all?.storedAt ?? 0) <= startedAt) {
            chatListCache.current.all = { chats: list, storedAt: Date.now() };
            setAllChatOwners(list);
          }
          allChatsPrefetchedForTenant.current = tenant;
        }
        return list;
      });
      allChatsPrefetch.current = { tenant, promise };
      void promise.catch(() => undefined).finally(() => {
        if (allChatsPrefetch.current?.promise === promise) allChatsPrefetch.current = null;
      });
    }
  }, []);

  const refreshChats = useCallback(async (request = chatListReads.current.begin()) => {
    const requestedView = chatViewRef.current;
    const requestedSearch = searchRef.current;
    let list: ChatSummary[];
    try {
      list = await listChats(requestedSearch, requestedView, chatListLimitsRef.current[requestedView]);
    } catch (cause) {
      // Only the latest failed read owns the requested view. An older failure
      // must not roll back a newer selection that is still in flight.
      chatViewRef.current = chatViewAfterFailedRead(
        chatListReads.current.isCurrent(request),
        chatViewRef.current,
        chatListRef.current.view
      );
      throw cause;
    }
    if (!chatListReads.current.isCurrent(request)) return chatsRef.current;
    if (requestedSearch.trim().length === 0) {
      chatListCache.current[requestedView] = { chats: list, storedAt: Date.now() };
    }
    commitChatList(requestedView, list, requestedView === "all" && requestedSearch.trim().length === 0);
    setChatListFresh(true);
    prefetchAllChatsAfterMineLoad(requestedView, requestedSearch);
    return list;
  }, [commitChatList, prefetchAllChatsAfterMineLoad]);
  // A chat whose stored names were repaired shows them in Recents without a reload.
  const refreshChatIndex = useCallback(() => {
    void refreshChats().catch(() => undefined);
  }, [refreshChats]);

  /**
   * Reads one more page of older chats once the list is scrolled to its end.
   * `chatListLimits` only grows after the read succeeds, so a failed read
   * leaves the end marker in place to retry on the next scroll to the end.
   */
  const loadMoreChats = useCallback(() => {
    const requestedView = chatViewRef.current;
    if (loadingMoreChats.current[requestedView]) return;
    const limits = chatListLimitsRef.current;
    if (chatListRef.current.view !== requestedView || chatListRef.current.chats.length < limits[requestedView]) return;
    const requestedLimit = limits[requestedView] + CHAT_LIST_PAGE_SIZE;
    // A workspace switch replaces `loadingMoreChats.current` and resets the
    // limits, so a read that settles after it leaves the new workspace alone.
    const loading = loadingMoreChats.current;
    loading[requestedView] = true;
    chatListLimitsRef.current = { ...limits, [requestedView]: requestedLimit };
    void refreshChats()
      .then(() => {
        if (loadingMoreChats.current !== loading) return;
        setChatListLimits((loaded) => ({ ...loaded, [requestedView]: Math.max(loaded[requestedView], requestedLimit) }));
      })
      .catch((cause: unknown) => {
        if (loadingMoreChats.current !== loading) return;
        if (chatListLimitsRef.current[requestedView] === requestedLimit) {
          chatListLimitsRef.current = { ...chatListLimitsRef.current, [requestedView]: limits[requestedView] };
        }
        setError(messageFor(cause));
      })
      .finally(() => { loading[requestedView] = false; });
  }, [refreshChats]);

  /**
   * Every keystroke is a database query, so it waits for typing to pause. The
   * search runs there rather than here because it matches what was said in each
   * chat, and a browser only has the messages of the chats it has opened.
   */
  useEffect(() => {
    const previous = searchRef.current;
    searchRef.current = search;
    // The first load already reads the unfiltered list, so an empty field that
    // was never typed in is not a second read of the same thing.
    if (previous === search) return;
    let live = true;
    const timer = window.setTimeout(() => {
      const requestedView = chatViewRef.current;
      const request = chatListReads.current.begin();
      void listChats(search, requestedView, chatListLimitsRef.current[requestedView])
        .then((list) => {
          if (!live || !chatListReads.current.isCurrent(request)) return;
          commitChatList(requestedView, list, requestedView === "all" && search.trim().length === 0);
          prefetchAllChatsAfterMineLoad(requestedView, search);
        })
        .catch((cause: unknown) => {
          if (live) setError(messageFor(cause));
        });
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [commitChatList, prefetchAllChatsAfterMineLoad, search]);

  /**
   * A draft has no session to replay, so it hydrates here rather than in the
   * effect below: the workspace then mounts on the same render as the click,
   * instead of leaving an empty shell up for a frame.
   */
  const commitOpenChat = useCallback((next: OpenChat, nextView: ConsoleView = "chats", address?: string) => {
    continuationQueue.current.select(next.key);
    chatNavigationGeneration.current += 1;
    cancelStoredTranscriptLoad();
    const early = initialHistoryRead.current;
    if (early !== null && (early.sessionId !== next.sessionId || early.tenantKey !== tenantKey || nextView !== "chats")) {
      early.controller.abort();
      initialHistoryRead.current = null;
    }
    const previousHistory = historicalTranscriptRef.current;
    if (previousHistory !== null && previousHistory.messages.length > 0) {
      const key = JSON.stringify([previousHistory.tenantKey, previousHistory.sessionId]);
      historicalTranscripts.current.delete(key);
      historicalTranscripts.current.set(key, previousHistory);
      if (historicalTranscripts.current.size > 10) {
        historicalTranscripts.current.delete(historicalTranscripts.current.keys().next().value!);
      }
    }
    replayGeneration.current += 1;
    rememberOpenChat(next.sessionId);
    if (next.sessionId === null) {
      window.sessionStorage.setItem(unsentDraftStorageKey(unsentDraftScope), next.key);
    }
    openChatIdRef.current = next.sessionId;
    const previousReplay = next.sessionId === null ? undefined : replays.current.get(next.sessionId);
    const cached = reopeningChatHydration(previousReplay, next.status, next.runSequence);
    const cachedRunning = cached !== undefined && hydrationLiveTurnId(cached) !== undefined;
    const pendingMessage = next.sessionId === null ? null : readPendingChatMessage(next.sessionId, next.key);
    const revalidatingCache = cachedRunning || pendingMessage !== null && pendingMessage.settled !== true;
    if (next.sessionId !== null && previousReplay !== undefined && cached === undefined) {
      replays.current.delete(next.sessionId);
    }
    if (next.sessionId !== null && cached !== undefined) {
      // Reopening counts as using the entry, so a chat people move between is
      // retained ahead of one they only glanced at earlier.
      rememberReplay(replays.current, next.sessionId, cached);
    }
    openRef.current = next;
    setOpen(next);
    setStartedSessionId(null);
    setRolled(null);
    // A settled cache paints immediately. An unfinished prefix is revalidated
    // from its cursor before execution controls and live tools are restored.
    // Initial baseline hydration keeps Workspace and Composer mounted immediately
    // rather than flickering or hiding the prompt input while waiting on the network.
    const initialHydration: ChatHydration = next.sessionId === null
      ? EMPTY_HYDRATION
      : (revalidatingCache ? undefined : cached) ?? { session: { sessionId: next.sessionId, streamIndex: 0 }, events: [] };
    workspaceSeedCursorRef.current = `${next.key}:${initialHydration.session.streamIndex}`;
    setHydration(initialHydration);
    dispatchReplayOpening({ type: "open", pending: next.sessionId !== null && (cached === undefined || revalidatingCache), revalidatingCache });
    const cachedHistory = historicalTranscripts.current.get(JSON.stringify([tenantKey, next.sessionId]));
    setHistoricalTranscript(next.sessionId === null
      ? null
      : cachedHistory === undefined
        ? initialHistoricalTranscript(next.sessionId, tenantKey)
        : restartHistoricalTranscript(cachedHistory));

    setHydrationError(null);
    // A page with its own address, such as New agent, is a step Back returns from.
    if (nextView === "chats" && (viewRef.current !== "chats" || address !== undefined)) {
      const path = address ?? (next.sessionId === null ? "/" : `/chats/${encodeURIComponent(next.sessionId)}`);
      if (window.location.pathname !== path) window.history.pushState(null, "", path);
    }
    viewRef.current = nextView;
    setView(nextView);
    setError(null);
  }, [cancelStoredTranscriptLoad, setHistoricalTranscript, tenantKey, unsentDraftScope]);

  /** `address` replaces the chat's own path, for a chat shown as another page, like an agent's. */
  const openChat = useCallback((next: OpenChat, nextView: ConsoleView = "chats", source: "sidebar" | "navigation" = "navigation", address?: string, measuredFromBootstrap = false) => {
    if (!measuredFromBootstrap) {
      initialHistoryRead.current?.controller.abort();
      initialHistoryRead.current = null;
    }
    if (next.sessionId !== null && nextView === "chats") {
      const cache = historicalTranscripts.current.get(JSON.stringify([tenantKey, next.sessionId]));
      if (!measuredFromBootstrap) chatOpenPerformance.current.begin(next.sessionId, (cache?.messages.length ?? 0) > 0, source);
    } else {
      chatOpenPerformance.current.cancel();
    }
    const current = openRef.current;
    const activeNode = activeWorkspaceNodeRef.current;
    setBackgroundDeliveries((existing) => {
      const retained = new Map(existing);
      if (
        current !== null
        && (deliveryPendingKeysRef.current.has(current.key) || queuePreparingKeysRef.current.has(current.key))
        && activeNode?.key === current.key
      ) {
        retained.set(current.key, activeNode.node);
      }
      retained.delete(next.key);
      return retained.size === existing.size
        && [...retained.entries()].every(([key, node]) => existing.get(key) === node)
        ? existing
        : retained;
    });
    commitOpenChat(next, nextView, address);
  }, [commitOpenChat, tenantKey]);

  const openSetupDestination = useCallback((destination: SetupDestination, connectionIntent?: SetupConnectionIntent) => {
    if (destination === "chats") {
      openChat(draftChat());
      return;
    }
    if (destination === "connections" || destination === "models") {
      setConnectionSetupIntent(connectionIntent ?? null);
    }
    selectView(destination as ConsoleView);
  }, [openChat, selectView]);

  /**
   * Where a Getting started button goes: a page, a flow on it such as
   * connecting a model, or a new chat, where the journey starts.
   */
  const openTourDestination = useCallback((destination: ConsoleView, intent?: SetupConnectionIntent) => {
    if (intent !== undefined || destination === "chats") openSetupDestination(destination, intent);
    else selectView(destination);
  }, [openSetupDestination, selectView]);

  const clearConnectionSetupIntent = useCallback(() => {
    setConnectionSetupIntent(null);
  }, []);

  // Personal picked without a Codex account is a connect prompt, so it lands
  // the member in Models settings with the Codex sheet already open.
  const connectPersonal = useCallback((provider: "codex" | "claude" = "codex") => {
    openSetupDestination("models", provider === "claude" ? "claude-account" : "model-account");
  }, [openSetupDestination]);

  const openModelSettings = useCallback(() => openSetupDestination("models"), [openSetupDestination]);
  const connectByok = useCallback((provider: "openai" | "anthropic" | "openrouter") => {
    openSetupDestination("models", `model-key:${provider}`);
  }, [openSetupDestination]);

  const releaseBackgroundDelivery = useCallback((workspaceKey: string) => {
    if (deliveryPendingKeysRef.current.has(workspaceKey) || queuePreparingKeysRef.current.has(workspaceKey)) return;
    setBackgroundDeliveries((existing) => {
      if (!existing.has(workspaceKey)) return existing;
      const retained = new Map(existing);
      retained.delete(workspaceKey);
      return retained;
    });
  }, []);

  /** The session whose workspace reports an agent run still working or waiting on a person. */
  const [agentRunPendingSession, setAgentRunPendingSession] = useState<string | null>(null);
  const onAgentRunPendingChange = useCallback((sessionId: string, pending: boolean) => {
    setAgentRunPendingSession((current) => pending ? sessionId : current === sessionId ? null : current);
  }, []);

  const onDeliveryPendingChange = useCallback((workspaceKey: string, pending: boolean) => {
    if (pending) deliveryPendingKeysRef.current.add(workspaceKey);
    else {
      deliveryPendingKeysRef.current.delete(workspaceKey);
      setDeliveryRevision(revision => revision + 1);
      releaseBackgroundDelivery(workspaceKey);
    }
  }, [releaseBackgroundDelivery]);

  const onQueuePreparingChange = useCallback((workspaceKey: string, preparing: boolean) => {
    const keys = queuePreparingKeysRef.current;
    if (keys.has(workspaceKey) === preparing) return;
    if (preparing) keys.add(workspaceKey);
    else keys.delete(workspaceKey);
    if (!preparing) releaseBackgroundDelivery(workspaceKey);
    setQueuePreparationRevision((revision) => revision + 1);
  }, [releaseBackgroundDelivery]);

  /** The Setup steps done in this workspace, which Getting started skips and celebrates. */

  const startChatWithPrompt = useCallback((prompt: string) => {
    const next = draftChat();
    keepDraft(next.key, prompt);
    openChat(next);
  }, [openChat]);

  /**
   * Opens the New agent page: a fresh chat with Puffle about the agent. A
   * request, such as a directory card's, waits in the composer for the person
   * to send. Once sent it is an ordinary chat at `/chats/<id>`, so the New
   * agent address never names a session.
   */
  const openAgentCreation = useCallback((options: { request?: string } = {}) => {
    setSelectedAutomationId(null);
    setAgentSection(null);
    // The composer opens empty, or on a directory card's request; the
    // authoring prompt is put in front of the first message as it is sent.
    const next = draftChat();
    if (options.request !== undefined) keepDraft(next.key, options.request);
    setAgentCreation({ tenant: tenantKey, key: next.key });
    openChat(next, "chats", "navigation", pathForAutomation("new"));
  }, [openChat, tenantKey]);

  /**
   * New agent is that chat, and so is Agents before a workspace has any: the
   * first thing to do there is make one.
   */
  useEffect(() => {
    // The first load opens a chat once it has read the chat list; until it
    // has, anything opened here would be replaced by it.
    if (view !== "automations" || !startupOpened) return;
    if (selectedAutomationId === "new") {
      openAgentCreation();
      return;
    }
    if (selectedAutomationId !== null || !automationsLoaded || automations.length > 0 || automationsListError !== null) return;
    // The list in hand can predate an agent just made in chat, so it is read
    // again before Agents is taken to mean none.
    let live = true;
    void listAgents().then((fresh) => {
      if (!live) return;
      if (fresh.length > 0) {
        setAutomations(fresh);
        return;
      }
      // Replaced rather than pushed, so Back does not land on an Agents list
      // that only sends it here again.
      window.history.replaceState(null, "", pathForAutomation("new"));
      openAgentCreation();
    }, (cause: unknown) => {
      if (live) setAutomationsListError(agentErrorMessage(cause, "Agents could not be loaded. Try again."));
    });
    return () => {
      live = false;
    };
  }, [automations.length, automationsListError, automationsLoaded, openAgentCreation, selectedAutomationId, startupOpened, view]);


  /**
   * Opens an agent's page: its one permanent conversation, addressed as the
   * agent rather than as a chat, with a run's place in it when one was picked.
   * The Agents list underneath goes back to the list, so Agents in the sidebar
   * and the trail in the top bar both land there.
   */
  const openAgentChat = useCallback((agentId: string, sessionId: string, run?: AgentRun) => {
    const chat = chatsRef.current.find(item => chatIdOf(item) === sessionId || item.priorSessionIds.includes(sessionId));
    const resolvedSessionId = chat === undefined ? sessionId : chatIdOf(chat);
    setAutomationConversation({ tenant: tenantKey, agentId, sessionId: resolvedSessionId, runAt: run ? automationOccurrenceAt(run.occurrence) : undefined });
    // A run's place can be in an older conversation; only the agent's own is remembered.
    if (run === undefined && userId) rememberAgentConversation(window.localStorage, tenantKey, userId, agentId, resolvedSessionId);
    setSelectedAutomationId(null);
    setAgentSection(null);
    // Already on screen, for a run picked from its own Activity: only the
    // place in it changes. Reopening would replay and drop a live stream.
    if (viewRef.current === "chats" && openRef.current?.sessionId === resolvedSessionId) return;
    openChat(
      { key: resolvedSessionId, sessionId: resolvedSessionId, priorSessionIds: chat?.priorSessionIds, status: chat?.status, runSequence: chat?.runSequence },
      "chats",
      "navigation",
      pathForAutomation(agentId)
    );
  }, [openChat, tenantKey, userId]);
  const openAgentChatRef = useRef(openAgentChat);
  openAgentChatRef.current = openAgentChat;

  /**
   * An agent picked on the Agents page opens as its conversation, found from
   * its runs. A conversation found once is kept, so going back to an agent
   * opens it at once; an agent that has not run yet is asked again next time,
   * because by then it may have.
   */
  const agentConversations = useRef(new Map<string, string>());
  /**
   * Opens an agent straight into its conversation when that is already known,
   * in one step as a chat opens, so the header and composer stay on screen.
   */
  const openKnownAgentConversation = useCallback((agent: Agent): boolean => {
    const known = agent.conversationId ?? agentConversations.current.get(JSON.stringify([tenantKey, agent.agentId]));
    if (!known) return false;
    const path = pathForAutomation(agent.agentId);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
    openAgentChat(agent.agentId, known);
    return true;
  }, [openAgentChat, tenantKey]);
  /** The agent whose page opened from this browser's remembered conversation, until the list confirms it. */
  const openedFromMemory = useRef<string | null>(null);
  const [agentLookup, setAgentLookup] = useState<{ key: string; state: "loading" | "none" | "failed" } | null>(null);
  const [agentLookupRetry, setAgentLookupRetry] = useState(0);
  const lookupAgentId = view === "automations"
    && agentSection === null
    && selectedAutomationId !== null
    && selectedAutomationId !== "new"
    && selectedAutomationId !== AUTOMATION_DIRECTORY_PATH_ID
    ? selectedAutomationId
    : null;
  const lookupAgent = lookupAgentId === null ? undefined : automations.find((item) => item.agentId === lookupAgentId);
  const lookupAgentKnown = lookupAgent !== undefined;
  const lookupConversationId = lookupAgent?.conversationId;
  const lookupKey = lookupAgentId === null ? null : JSON.stringify([tenantKey, lookupAgentId]);
  useEffect(() => {
    if (lookupAgentId === null || lookupKey === null || !startupOpened) return;
    if (!lookupAgentKnown) {
      // An agent page opened by its address would wait on the whole Agents
      // list to learn its conversation. The one this browser last opened for
      // the agent opens now; the list corrects it when it arrives.
      const remembered = automationsLoaded || !userId
        ? undefined : recallAgentConversation(window.localStorage, tenantKey, userId, lookupAgentId);
      if (remembered !== undefined) {
        openedFromMemory.current = lookupAgentId;
        // Leaving Agents drops that pane's list read, so this page applies it.
        // A failed read leaves the remembered conversation as it is.
        const freshAutomations = claimPaneRead("automations");
        void listAgents().then((loaded) => {
          if (!freshAutomations()) return;
          setAutomations(loaded);
          setAutomationsLoaded(true);
        }, () => undefined);
        openAgentChatRef.current(lookupAgentId, remembered);
      }
      return;
    }
    // The agents list names each agent's conversation; a lookup through its
    // runs is only for an agent listed before that was known.
    const found = lookupConversationId ?? agentConversations.current.get(lookupKey);
    if (found !== undefined) {
      openAgentChatRef.current(lookupAgentId, found);
      return;
    }
    let live = true;
    // An agent the list says has not run shows its first-run page at once; its runs are still
    // read behind it, in case it has run since the list was.
    const notRun = lookupConversationId === null;
    setAgentLookup({ key: lookupKey, state: notRun ? "none" : "loading" });
    findAgentConversation(lookupAgentId).then((sessionId) => {
      if (!live) return;
      if (sessionId === null) {
        setAgentLookup({ key: lookupKey, state: "none" });
        return;
      }
      agentConversations.current.set(lookupKey, sessionId);
      openAgentChatRef.current(lookupAgentId, sessionId);
    }, () => {
      if (live && !notRun) setAgentLookup({ key: lookupKey, state: "failed" });
    });
    return () => {
      live = false;
    };
  }, [agentLookupRetry, automationsLoaded, claimPaneRead, lookupAgentId, lookupAgentKnown, lookupConversationId, lookupKey, startupOpened, tenantKey, userId]);
  const agentConversationState = lookupKey === null
    ? undefined
    : agentLookup?.key === lookupKey ? agentLookup.state : "loading";

  const pageAgentId = viewingAutomationConversation ? automationConversation?.agentId ?? null : lookupAgentId;
  const pageAgent = pageAgentId === null ? undefined : automations.find((item) => item.agentId === pageAgentId);
  /**
   * Opens one of an agent's own pages at its own address: the agent on screen,
   * or the one picked from its row in the Agents list.
   */
  const openAgentSection = useCallback((tab: AutomationTab, agentId: string | null = pageAgentId) => {
    if (agentId === null) return;
    landing.current = null;
    setSelectedAutomationId(agentId);
    setAutomationTab(tab);
    setAgentSection(tab);
    viewRef.current = "automations";
    setView("automations");
    const path = pathForAgentSection(agentId, tab);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, [pageAgentId]);
  /**
   * Agents from the sidebar opens at once, never after a read: on a wide
   * screen straight onto the first agent, in skeletons while anything is still
   * loading. With none in hand it is the New agent page, and the list is read
   * again behind it, so one made meanwhile opens the list. An empty list is
   * never drawn on the way.
   */
  const openAgents = useCallback(() => {
    const showList = (list: readonly Agent[]) => {
      const first = window.matchMedia?.("(max-width: 768px)").matches ? undefined : firstAgent(list);
      if (first !== undefined && openKnownAgentConversation(first)) return;
      setSelectedAutomationId(first?.agentId ?? null);
      setAgentSection(null);
      selectView("automations");
      if (first !== undefined) window.history.replaceState(null, "", pathForAutomation(first.agentId));
    };
    if (!automationsLoaded || automations.length > 0) {
      showList(automations);
      return;
    }
    if (!onNewAgentPageRef.current) openAgentCreation();
    void listAgents().then((fresh) => {
      if (fresh.length === 0) return;
      setAutomations(fresh);
      showList(fresh);
    }, () => undefined);
  }, [automations, automationsLoaded, openAgentCreation, openKnownAgentConversation, selectView]);
  /**
   * A page inside Agents the pane draws itself, such as the directory or an
   * agent's Settings. It names itself in the top bar like an agent's
   * conversation does, so the shell gives it the heading to render into.
   */
  const onAgentsInnerPage = view === "automations" && selectedAutomationId !== null && selectedAutomationId !== "new";
  const [agentsTopbarSlot, setAgentsTopbarSlot] = useState<HTMLSpanElement | null>(null);
  /** Back to the Agents list from an agent's page. */
  const leaveAgentPage = useCallback(() => {
    setSelectedAutomationId(null);
    setAgentSection(null);
    selectView("automations");
  }, [selectView]);
  /** Opens an agent's conversation, as picked from the agents column. */
  const openAgentPage = useCallback((agentId: string) => {
    if (viewingAutomationConversation && automationConversation?.agentId === agentId) return;
    landing.current = null;
    const agent = automations.find((item) => item.agentId === agentId);
    if (agent !== undefined && openKnownAgentConversation(agent)) return;
    setSelectedAutomationId(agentId);
    setAgentSection(null);
    viewRef.current = "automations";
    setView("automations");
    const path = pathForAutomation(agentId);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, [automationConversation?.agentId, automations, openKnownAgentConversation, viewingAutomationConversation]);
  const openAgentsDirectory = useCallback(() => {
    landing.current = null;
    setSelectedAutomationId(AUTOMATION_DIRECTORY_PATH_ID);
    setAgentSection(null);
    viewRef.current = "automations";
    setView("automations");
    const path = pathForAutomation(AUTOMATION_DIRECTORY_PATH_ID);
    if (window.location.pathname !== path) window.history.pushState(null, "", path);
  }, []);
  /**
   * Leaving an agent's settings with changes not saved asks first, as the
   * settings page itself does, when the way out is the agents column.
   */
  const agentSettingsDirty = useRef(false);
  const [pendingAgentLeave, setPendingAgentLeave] = useState<(() => void) | null>(null);
  // Counts confirmed discards, so the settings form drops its edits even when it stays mounted.
  const [agentEditsDiscarded, setAgentEditsDiscarded] = useState(0);
  const leaveAgentSettings = useCallback((action: () => void) => {
    if (agentSettingsDirty.current) setPendingAgentLeave(() => action);
    else action();
  }, []);
  const onAgentSettingsDirty = useCallback((dirty: boolean) => {
    agentSettingsDirty.current = dirty;
  }, []);
  /** Agents opens on its first agent, except on a phone, where the list is the page. */
  useEffect(() => {
    if (view !== "automations" || selectedAutomationId !== null || agentSection !== null || !automationsLoaded || !startupOpened) return;
    if (window.matchMedia?.("(max-width: 768px)").matches) return;
    const first = firstAgent(automations);
    if (first === undefined) return;
    window.history.replaceState(null, "", pathForAutomation(first.agentId));
    setSelectedAutomationId(first.agentId);
  }, [agentSection, automations, automationsLoaded, selectedAutomationId, startupOpened, view]);
  /**
   * A run that could not continue the agent's conversation starts a newer one,
   * and that is where its answer is. The page follows it, unless the person
   * picked an older run to look at.
   */
  const latestAgentConversation = viewingAutomationConversation ? pageAgent?.conversationId ?? null : null;
  useEffect(() => {
    if (latestAgentConversation === null || automationConversation === null || automationConversation.runAt !== undefined) return;
    if (latestAgentConversation === automationConversation.sessionId || openRef.current?.priorSessionIds?.includes(latestAgentConversation)) return;
    const agentId = automationConversation.agentId;
    agentConversations.current.set(JSON.stringify([tenantKey, agentId]), latestAgentConversation);
    const opened = openRef.current;
    if (opened === null || opened.sessionId !== automationConversation.sessionId || viewRef.current !== "chats") {
      openAgentChat(agentId, latestAgentConversation);
      return;
    }
    // A run on a fresh session usually continues the open chat. Then the chat
    // moves onto that session where it stands; only another chat opens fresh.
    const controller = new AbortController();
    const unchanged = () => !controller.signal.aborted && openRef.current === opened && tenantKeyRef.current === tenantKey;
    void (async () => {
      let direct: Awaited<ReturnType<typeof getChatBootstrap>>;
      try {
        direct = await recoverChatRead(() => getChatBootstrap(latestAgentConversation, controller.signal), controller.signal);
      } catch {
        if (unchanged()) openAgentChat(agentId, latestAgentConversation);
        return;
      }
      if (!unchanged()) return;
      const chat = direct.chat;
      if (chat === null || !continuesOpenChat({
        openSessionId: opened.sessionId!, nextSessionId: chat.id, nextPriorSessionIds: chat.priorSessionIds
      }) || !chatLogs.current.has(tenantKey, opened.sessionId!)) {
        openAgentChat(agentId, latestAgentConversation);
        return;
      }
      // The open session's last turns reach the log before its live rows go.
      await chatLogMoves.current?.catchUp();
      if (!unchanged()) return;
      chatLogMoves.current?.continueInPlace(agentId, opened, direct);
    })();
    return () => controller.abort();
  }, [automationConversation, latestAgentConversation, openAgentChat, tenantKey]);
  /**
   * A remembered conversation can outlive its agent. Once the list says the
   * agent is gone, the hint is dropped and the page shows the agent's own
   * address as it would have without one.
   */
  useEffect(() => {
    const agentId = openedFromMemory.current;
    if (agentId === null || !automationsLoaded) return;
    openedFromMemory.current = null;
    if (automations.some((item) => item.agentId === agentId)) return;
    if (userId) forgetAgentConversation(window.localStorage, tenantKey, userId, agentId);
    if (!viewingAutomationConversation || automationConversation?.agentId !== agentId) return;
    setSelectedAutomationId(agentId);
    setAgentSection(null);
    viewRef.current = "automations";
    setView("automations");
  }, [automationConversation?.agentId, automations, automationsLoaded, tenantKey, userId, viewingAutomationConversation]);

  /** A run picked from an agent's Activity opens at its place in the agent's conversation. */
  const openAgentRun = useCallback((sessionId: string, run?: AgentRun) => {
    const agentId = run?.agentId ?? selectedAutomationId ?? pageAgentId;
    if (agentId === null) return;
    openAgentChat(agentId, sessionId, run);
  }, [openAgentChat, pageAgentId, selectedAutomationId]);

  useEffect(() => () => {
    storedTranscriptLoad.current?.controller.abort();
    storedTranscriptLoad.current = null;
    initialHistoryRead.current?.controller.abort();
    initialHistoryRead.current = null;
  }, []);

  useEffect(() => {
    const sessionId = addressedSessionIdRef.current;
    const current = historicalTranscriptRef.current;
    if (current?.tenantKey === tenantKey) return;
    cancelStoredTranscriptLoad();
    if (initialHistoryRead.current?.tenantKey !== tenantKey) {
      initialHistoryRead.current?.controller.abort();
      initialHistoryRead.current = null;
    }
    setHistoricalTranscript(sessionId === null ? null : initialHistoricalTranscript(sessionId, tenantKey));
  }, [cancelStoredTranscriptLoad, rolled, setHistoricalTranscript, tenantKey]);

  /**
   * Lightweight pane state loads beside the chat rather than in front of it.
   * Connections are intentionally absent: Executor is a remote dependency, so
   * Plugins reads only when that pane opens and can never slow every chat load.
   * A pane that fails leaves the chat alone and is retried when it is opened.
   */
  const loadPanes = useCallback(() => {
    const freshChannels = claimPaneRead("channels");
    void listChannels().then((loaded) => {
      if (freshChannels()) setChannels(loaded);
    }).catch(() => undefined);
    const freshSkills = claimPaneRead("skills");
    void listSkills().then((loaded) => {
      if (!freshSkills()) return;
      setSkills(loaded.skills);
      setSkillLimits(loaded.limits);
      setSkillsPermissions({ canManage: loaded.canManage, readOnlyReason: loaded.readOnlyReason });
    }).catch(() => undefined);
    const freshInstructions = claimPaneRead("instructions");
    void getInstructions().then((loaded) => {
      if (freshInstructions()) setInstructions(loaded);
    }).catch(() => undefined);
    void refreshModelChoice().catch(() => undefined);
    if (initialView !== "automations") {
      const freshAutomations = claimPaneRead("automations");
      void listAgents().then((loaded) => {
        if (freshAutomations()) {
          setAutomations(loaded);
          setAutomationsLoaded(true);
        }
      }).catch(() => {
        if (freshAutomations()) setAutomationsLoaded(true);
      });
    }
    void refreshModelAccount().catch(() => undefined);
    const freshBilling = claimPaneRead("billing");
    void getBilling().then((loaded) => {
      if (freshBilling()) setBilling(loaded);
    }).catch(() => undefined);
  }, [claimPaneRead, initialView, refreshModelAccount, refreshModelChoice]);

  useEffect(() => {
    const revalidate = () => {
      void refreshModelAccount().catch(() => undefined);
      refreshBillingQuietly();
    };
    window.addEventListener("focus", revalidate);
    window.addEventListener("online", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("online", revalidate);
    };
  }, [refreshBillingQuietly, refreshModelAccount]);

  const loadSession = useCallback(async () => {
    // A late startup response must not replace a chat the member has since opened.
    const openingGeneration = chatNavigationGeneration.current;
    sessionBootstrap.current?.abort();
    const startup = new AbortController();
    sessionBootstrap.current = startup;
    const isCurrent = () => !startup.signal.aborted
      && chatNavigationGeneration.current === openingGeneration && tenantKeyRef.current === tenantKey;
    let early: typeof initialHistoryRead.current = null;
    setSessionError(null);
    setError(null);
    try {
      // The chat named in the address, or whatever this tab was last on: a
      // reload that drops the user into a different chat loses the one they
      // were writing in. An address wins over both, and it is opened even when
      // the index does not list it, since a session replays by its own id.
      const forceNew = new URLSearchParams(window.location.search).get("new") === "1";
      // A tab left on a new chat returns to one, as a tab left on a chat returns to that chat.
      const freshChat = forceNew || (initialChatId === undefined && opensNewChat());
      if (forceNew) window.history.replaceState(null, "", "/");
      if (!forceNew && initialChatId !== undefined) {
        // Saved messages authorize their own read. Execution metadata and
        // controls connect independently after this readable chat mounts.
        initialHistoryRead.current?.controller.abort();
        const controller = new AbortController();
        const cache = historicalTranscripts.current.get(JSON.stringify([tenantKey, initialChatId]));
        chatOpenPerformance.current.begin(initialChatId, (cache?.messages.length ?? 0) > 0);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
        early = {
          sessionId: initialChatId,
          tenantKey,
          controller,
          log: chatLogs.current.has(tenantKey, initialChatId) ? undefined : fetchChatLogOpen({
            sessionId: initialChatId,
            getToken,
            signal,
            openPerformance: chatOpenPerformance.current
          }).catch(() => undefined)
        };
        initialHistoryRead.current = early;
        void refreshChats().catch(() => undefined);
        loadPanes();
        openChat({ key: initialChatId, sessionId: initialChatId },
          initialConsoleView(window.location.pathname, landing.current), "navigation", undefined, true);
        landing.current = null;
        return;
      }
      if (!forceNew && initialAutomationId !== undefined && initialAutomationId !== "new"
        && initialAutomationId !== AUTOMATION_DIRECTORY_PATH_ID) {
        // Agent metadata and chat history each verify their own org access.
        // Opening this addressed pane needs neither a session nor Recents read.
        void refreshChats().catch(() => undefined);
        loadPanes();
        openChat(draftChat(), initialConsoleView(window.location.pathname, landing.current));
        landing.current = null;
        return;
      }
      const landingView = initialConsoleView(window.location.pathname, landing.current);
      if (!forceNew && initialChatId === undefined && landingView !== "chats" && landingView !== "automations") {
        // A page such as Models paints from its own org-checked reads. Waiting
        // on the session and Recents to choose a chat it does not show only
        // holds its loading placeholder, so it opens beside a new chat and the
        // session check still reports an unavailable workspace when it lands.
        // An unsent message keeps its draft key, so New chat and `/` still recover it.
        const unsent = savedUnsentDraft(unsentDraftScopeRef.current);
        const draft = unsent ?? draftChat();
        landingPlaceholderRef.current = unsent === null ? draft.key : null;
        void getSession().catch((cause: unknown) => {
          if (startup.signal.aborted || tenantKeyRef.current !== tenantKey || openRef.current?.key !== draft.key) return;
          const refusal = sessionErrorFrom(cause);
          // A passing failure must not unmount a page the person may be
          // editing; only a refusal no retry can fix does.
          if (refusal.retryable) return;
          openChatIdRef.current = null;
          openRef.current = null;
          setOpen(null);
          setHydration(null);
          setSessionError(refusal);
        });
        void refreshChats().catch(() => undefined);
        loadPanes();
        const remembered = rememberedOpenChat();
        openChat(draft, landingView);
        // The placeholder is not a chat the person chose to return to.
        if (remembered === null) window.sessionStorage.removeItem(OPEN_CHAT_KEY);
        else window.sessionStorage.setItem(OPEN_CHAT_KEY, remembered);
        landing.current = null;
        return;
      }
      const session = await getSession();
      if (!isCurrent()) return;
      loadPanes();
      let list: ChatSummary[];
      if (freshChat) {
        // Explicit new-chat intent cannot use Recents to choose a session.
        // Keep the verified bootstrap and draft recovery on the opening path.
        void refreshChats().catch(() => undefined);
        list = [];
      } else {
        list = await refreshChats();
      }
      if (!isCurrent()) return;
      const pendingDraft = initialChatId === undefined && window.location.pathname === "/"
        ? pendingDraftChatsRef.current.findLast((draft) => draft.recoveryOnly !== true)
        : undefined;
      const unsent = !forceNew && initialChatId === undefined && window.location.pathname === "/"
        ? savedUnsentDraft(unsentDraftScopeRef.current) : null;
      const listed = list.find((chat) => chatIdOf(chat) === rememberedOpenChat()) ?? list[0];
      const openFreshDraft = freshChat || retiredDraftLanding.current || unsent !== null;
      retiredDraftLanding.current = false;
      const chatId = openFreshDraft || pendingDraft !== undefined
        ? null
        : initialChatId ?? (listed === undefined ? null : chatIdOf(listed));
      const priors = list.find((chat) => chatIdOf(chat) === chatId)?.priorSessionIds;
      const chat = list.find((c) => chatIdOf(c) === chatId);
      const addressedView = initialConsoleView(window.location.pathname, landing.current);
      landing.current = null;
      openChat(
        chatId === null
          ? pendingDraft === undefined
            ? unsent ?? draftChat()
            : pendingDraft.sessionId === undefined
              ? { key: pendingDraft.draftKey, sessionId: null }
              : { key: pendingDraft.sessionId, sessionId: pendingDraft.sessionId }
          : {
            key: chatId,
            sessionId: chatId,
            priorSessionIds: priors,
            status: chat?.status,
            runSequence: chat?.runSequence
          },
        addressedView
      );
      // Opening a chat is what the console does with no instructions; the url
      // had some, and they outlive the load it was waiting on.
    } catch (cause) {
      if (!isCurrent()) return;
      if (early !== null) {
        early.controller.abort();
        initialHistoryRead.current = null;
        chatOpenPerformance.current.fail(early.sessionId);
      }
      setSessionError(sessionErrorFrom(cause));
    }
  }, [refreshChats, openChat, loadPanes, initialChatId, initialAutomationId, tenantKey]);

  /**
   * The page redirects a signed-out visitor, so this only runs for a signed-in
   * user, and reading the session route provisions their org on first sight.
   */
  useEffect(() => {
    void loadSession();
    return () => {
      sessionBootstrap.current?.abort();
      sessionBootstrap.current = null;
      initialHistoryRead.current?.controller.abort();
      initialHistoryRead.current = null;
    };
  }, [loadSession]);

  /**
   * Connect execution controls beside the independently readable saved chat.
   * If replay ends inside a turn eve is still running, keep following
   * that turn: the turn runs on the server whether or not this tab is watching
   * it, so a chat reopened or reloaded mid-turn has to reattach to the stream
   * rather than sit on a transcript that will never move.
   */
  useEffect(() => {
    if (open === null) return;
    const sessionId = open.sessionId;
    if (sessionId === null) {
      setHydration(EMPTY_HYDRATION);
      return;
    }
    if (readAuthFailureRef.current?.scope === JSON.stringify([tenantKey, sessionId])) return;
    let live = true;
    const generation = ++replayGeneration.current;
    const tenantAtStart = tenantKey;
    const cached = replays.current.get(sessionId);
    const pendingMessage = readPendingChatMessage(sessionId, open.key);
    const revalidatingCache = cached !== undefined && hydrationLiveTurnId(cached) !== undefined
      || pendingMessage !== null && pendingMessage.settled !== true;
    const current = () =>
      live
      && replayGeneration.current === generation
      && openChatIdRef.current === sessionId
      && tenantKeyRef.current === tenantAtStart;
    // Walking down the sidebar leaves a read per chat passed through, each one
    // still pulling a transcript nobody is going to look at.
    const dropped = new AbortController();
    // Content-free evidence of this opening: which read it chose, what each
    // step cost, and the moment the composer was allowed to send again.
    const replayId = crypto.randomUUID();
    const replayStartedAt = performance.now();
    const readsAtStart = streamReadTotals(sessionId);
    const sinceReplayStart = () => Math.max(0, Math.round(performance.now() - replayStartedAt));
    const traceReplay = (fields: ChatTraceFields) => dispatchChatTrace(sessionId, { phase: "replay", replay_id: replayId, ...fields });
    // Steps are observed on the side. Wrapping a step in another async
    // function would add a tick before its caller continues, and the opening's
    // ordering against navigation and the composer must stay exactly as it is.
    const observeStep = <T,>(step: NonNullable<ChatTraceFields["replay_step"]>, running: Promise<T>): Promise<T> => {
      const startedAt = performance.now();
      const duration = () => Math.max(0, Math.round(performance.now() - startedAt));
      traceReplay({ replay_step: step, status: "started" });
      void running.then(
        () => traceReplay({ replay_step: step, status: "ready", duration_ms: duration() }),
        cause => traceReplay({ replay_step: step, status: "failed", reason: dropped.signal.aborted ? "aborted" : "error",
          error_name: traceErrorName(cause), duration_ms: duration(), ...traceEnvironment() }));
      return running;
    };
    const retryTrace = traceReadRetry(sessionId, "replay", replayId);
    let sendsReleased = false;
    let replayFailed = false;
    // Every exit that lets the composer send again goes through here, so the
    // trace holds exactly one release per opening and how long it took.
    const releaseSends = () => {
      if (!sendsReleased) {
        sendsReleased = true;
        traceReplay({ replay_step: "open", status: "completed", duration_ms: sinceReplayStart(), ...streamReadsSince(sessionId, readsAtStart) });
      }
      setInitialReplayPending(false);
    };
    const adoptExecutionCursor = async (seed: string) => {
      // A completed replay must not drain a saved Send through the old cursor.
      // Finish any IME word and replace only the execution store in one commit.
      // The reader, focused input and draft remain mounted.
      setInitialReplayPending(true);
      await observeStep("handoff", prepareComposerHandoff(draftHandoff, dropped.signal));
      if (!current()) return;
      workspaceSeedCursorRef.current = seed;
      flushSync(() => {
        releaseSends();
        if (!locallyRunningWorkspacesRef.current.has(open.key)) setExecutionGeneration(count => count + 1);
      });
    };
    const clearSettledRunningHint = (session: ChatHydration["session"]) => {
      if (!current() || (session.waiting !== true && session.closed !== true)) return;
      // The durable boundary acknowledges this current replay's turn even if
      // sidebar search hides its row. Clear the local hint before adoption,
      // so execution cannot inherit a turn that already finished.
      setOptimisticRunningChats((current) => updateOptimisticRun(current, sessionId, false, -1));
    };
    void (async () => {
      let replayLoaded = false;
      let verifyingAccess = false;
      try {
        setHydrationError(null);
        // Agent conversations are absent from the sidebar. Resolve their
        // verified access and current run before choosing a cursor-only read.
        if (open.status === undefined && open.ignoreReplayCursor !== true) {
          verifyingAccess = true;
          const accessRead = observeStep("access", recoverChatRead(() => getChatBootstrap(sessionId, dropped.signal), dropped.signal,
            undefined, undefined, retryTrace));
          chatAccessReads.current.set(JSON.stringify([tenantAtStart, sessionId]), accessRead);
          const accessKey = JSON.stringify([tenantAtStart, sessionId]);
          let direct: Awaited<ReturnType<typeof getChatBootstrap>>;
          try {
            direct = await accessRead;
          } finally {
            if (chatAccessReads.current.get(accessKey) === accessRead) chatAccessReads.current.delete(accessKey);
          }
          if (!current()) return;
          verifyingAccess = false;
          const indexed = direct.chat;
          const openedId = indexed?.id ?? sessionId;
          chatAccess.current.set(openedId, direct);
          if (indexed !== null) directChats.current.set(openedId, indexed);
          if (indexed !== null && openedId !== sessionId) {
            setAutomationConversation((held) => held?.tenant === tenantAtStart && held.sessionId === sessionId
              ? { ...held, sessionId: openedId } : held);
            openChat({ ...open, key: openedId, sessionId: openedId, status: indexed.status,
              runSequence: indexed.runSequence, priorSessionIds: indexed.priorSessionIds },
            viewRef.current, "navigation", window.location.pathname);
            return;
          }
          setOpen((held) => held !== open ? held : {
            ...held,
            status: indexed?.status,
            runSequence: indexed?.runSequence,
            priorSessionIds: indexed?.priorSessionIds ?? held.priorSessionIds,
            ignoreReplayCursor: indexed === null
          });
          return;
        }
        const ignoreReplayCursor = open.ignoreReplayCursor === true;
        const stopRequested = chatsRef.current.find(chat => chatIdOf(chat) === sessionId)?.stopRequested === true
          || directChats.current.get(sessionId)?.stopRequested === true;
        if (stopRequested && cached?.continuedFrom === sessionId) {
          setHydration(cached);
          releaseSends();
          return;
        }
        // A chat copied from a published one has no live session behind it:
        // its saved history stands and the next message starts a fresh session.
        if (isChatCopySessionId(sessionId)) {
          const copied = continuationHydration(sessionId, []);
          rememberReplay(replays.current, sessionId, copied);
          setHydration(copied);
          setInitialReplayPending(false);
          return;
        }
        // Automation jobs stop as failed/input_requested while their chat
        // still holds an answerable question. Replay that durable control state.
        const running = open.status === "running" || open.status === "queued" || open.status === "waiting" || open.status === "failed" || ignoreReplayCursor || stopRequested;
        const replayMode = !running ? "cursor" as const : ignoreReplayCursor || cached === undefined ? "page" as const : "resume" as const;
        traceReplay({ replay_step: "open", status: "started", replay_mode: replayMode, chat_status: open.status ?? "unknown",
          ...(open.runSequence === undefined || open.runSequence < 0 ? {} : { run_sequence: open.runSequence }),
          cached: cached !== undefined, revalidating_cache: revalidatingCache, ...traceEnvironment() });
        const replayed = await recoverChatRead(() => running
          ? hydrateChat(sessionId, getToken, {
              // Cursor-only hydration can land after a new turn's first event.
              // Replay the bounded live suffix when the index reveals that turn.
              from: ignoreReplayCursor ? undefined : cached,
              onProgress: (progress) => {
                // An unfinished cache is historical until this read reaches
                // the current tail. Intermediate prefixes can still be busy
                // even when the missing terminal event is already durable.
                if (current() && !revalidatingCache) {
                  setHydration(mergeChatReplayHydration(hydrationRef.current, progress));
                }
              },
              signal: dropped.signal,
              status: open.status,
              runSequence: open.runSequence,
              hasCancelledReasoningPrefix: events => {
                const saved = historicalTranscriptRef.current;
                return current() && saved?.sessionId === sessionId && saved.tenantKey === tenantAtStart
                  && saved.phase === "beginning" && !saved.incomplete
                  && hasCancelledReasoningPrefix(sessionId, events, saved.messages);
              },
              holdsSavedTurn: sequence => {
                const saved = historicalTranscriptRef.current;
                return current() && saved?.sessionId === sessionId && saved.tenantKey === tenantAtStart
                  && savedTranscriptHoldsTurn(sessionId, sequence, saved.messages);
              }
            })
          : hydrateChatCursor(sessionId, getToken, dropped.signal), dropped.signal, undefined, undefined, retryTrace);
        if (!current()) return;
        replayLoaded = true;
        traceReplay({ replay_step: "open", status: "ready", replay_mode: replayMode, duration_ms: sinceReplayStart(),
          event_count: replayed.events.length, stream_index: Math.max(0, replayed.session.streamIndex),
          ...streamReadsSince(sessionId, readsAtStart) });
        // An interrupted Stop can leave canonical idle without a turn ending.
        // The repair endpoint requires the tenant's matching Stop receipt and
        // independently reads Eve; the browser's idle observation is only a
        // reason to request reconciliation, never proof of cancellation.
        if ((open.status === "running" || stopRequested) && open.runSequence !== undefined && replayed.session.waiting === true
          && !locallyRunningWorkspacesRef.current.has(open.key)
          && (pendingMessage === null || pendingMessageReceived(replayed, pendingMessage))
          && settledRunFromEvents(replayed.events, open.runSequence) === null) {
          const repair = await observeStep("repair", requestHistoricalTranscriptRepair({ sessionId, getToken, signal: dropped.signal, recover: true }));
          if (!current()) return;
          if (repair.state === "ready") {
            const direct = await getChatBootstrap(sessionId, dropped.signal);
            if (!current()) return;
            const indexed = direct.chat;
            if (indexed !== null && indexed.runSequence === open.runSequence && indexed.stopRequested === true
              && (indexed.status === "done" || indexed.status === "failed") && !locallyRunningWorkspacesRef.current.has(open.key)) {
              chatAccess.current.set(sessionId, direct);
              directChats.current.set(sessionId, indexed);
              await refreshChats();
              if (!current() || locallyRunningWorkspacesRef.current.has(open.key)) return;
              refreshTerminalTranscriptRef.current?.({ sessionId, tenantKey: tenantAtStart });
              // The runtime lost its turn projection as well as its terminal
              // event. Reusing it can restart at the stopped sequence. Keep
              // the saved chat, and use the existing replacement-session path
              // so the next accepted message cannot inherit that Stop receipt.
              setHydration(rememberContinuationHydration(replays.current, sessionId, replayed.events));
              setGeneration(count => count + 1);
              releaseSends();
              setOpen(held => held !== open ? held : { ...held, status: indexed.status, runSequence: indexed.runSequence });
              return;
            }
          }
        }
        // A session whose own stream ended is one eve can take no more messages
        // in, so instead of mounting the chat closed, it rolls over: the
        // transcript stands, and the next message starts a fresh session behind
        // the same chat.
        const openedHydration = mergeChatReplayHydration(hydrationRef.current,
          hydrationLiveTurnId(replayed) === undefined && !continuable(replayed.session)
            ? continuationHydration(sessionId, replayed.events)
            : replayed);
        rememberReplay(replays.current, sessionId, openedHydration);
        setHydration(openedHydration);
        const primaryPending = readPendingChatMessage(sessionId);
        const pendingFollows = [
          ...(primaryPending === null ? [] : [primaryPending]),
          ...readRetainedPendingChatMessages(sessionId)
        ].flatMap(pending => {
          const streamIndex = pendingTurnFollowStreamIndex(replayed, pending);
          return streamIndex === undefined ? [] : [{ pending, streamIndex }];
        });
        const liveTurnId = hydrationLiveTurnId(replayed);
        const pendingFollowIndex = pendingFollows.length === 0
          ? undefined : Math.min(...pendingFollows.map(pending => pending.streamIndex));
        if (liveTurnId === undefined && pendingFollowIndex === undefined) {
          clearSettledRunningHint(replayed.session);
          // Workspace mounted immediately on the empty cursor while this
          // replay loaded. useEveAgent seeds its store only on mount, so hand
          // the settled durable cursor to a fresh store before another send.
          // Otherwise that send follows from zero, stops at an old turn's
          // terminal boundary, and leaves the new server turn running while
          // the composer incorrectly returns to Submit.
          const seed = advanceWorkspaceSeed(
            workspaceSeedCursorRef.current,
            sessionId,
            openedHydration.session
          );
          if (seed.remount && !locallyRunningWorkspacesRef.current.has(open.key)) {
            await adoptExecutionCursor(seed.key);
          } else {
            workspaceSeedCursorRef.current = seed.key;
            releaseSends();
          }
          return;
        }
        releaseSends();
        const rewinding = pendingFollowIndex !== undefined && pendingFollowIndex < replayed.session.streamIndex;
        const retainedCount = Math.max(replayed.priorCount ?? 0,
          replayed.events.length - replayed.session.streamIndex + (pendingFollowIndex ?? replayed.session.streamIndex));
        const followHydration = !rewinding ? replayed : {
          ...replayed,
          events: replayed.events.slice(0, retainedCount),
          beforeIndex: Math.min(replayed.beforeIndex ?? pendingFollowIndex, pendingFollowIndex),
          recoveredInputCount: Math.min(replayed.recoveredInputCount ?? 0, retainedCount - (replayed.priorCount ?? 0)),
          session: { ...replayed.session, streamIndex: pendingFollowIndex }
        };
        const unreceivedPending = new Set(pendingFollows.map(({ pending }) => pending)
          .filter(pending => !pendingMessageReceived(replayed, pending)));
        const followStartedAt = performance.now();
        traceReplay({ replay_step: "follow", status: "started", stream_index: Math.max(0, followHydration.session.streamIndex) });
        const session = await followTurn(followHydration, getToken, (event) => {
          if (event.type === "message.received") {
            for (const pending of unreceivedPending) {
              if (messageReceivedMatchesPending(event, pending)) unreceivedPending.delete(pending);
            }
          }
        }, {
          signal: dropped.signal,
          onProgress: next => {
            if (!current()) return;
            // The saved suffix is ahead of this cursor. Keep the replay contiguous
            // instead of rendering or caching it across an unread middle range.
            if (rewinding) replays.current.delete(sessionId);
            // Pending sends are matched against their pre-send stream position.
            // Move the cursor and reopen cache with every followed commit so the
            // durable user row replaces its safety copy before settlement.
            hydrationRef.current = next;
            rememberReplay(replays.current, sessionId, next);
            setHydration(next);
          },
          // A stale tab's saved cursor can precede several turns sent in the
          // other tab. Cross waiting boundaries until every unresolved send
          // has its own durable receipt, then stop at the terminal boundary.
          ...(pendingFollowIndex === undefined ? {} : { stopAtBoundary: () => unreceivedPending.size === 0 })
        });
        traceReplay({ replay_step: "follow", status: "ready", duration_ms: Math.max(0, Math.round(performance.now() - followStartedAt)),
          stream_index: Math.max(0, session.streamIndex) });
        if (!current()) return;
        // Remounting on the settled turn hands the chat back to eve's own hook,
        // at the cursor the followed stream reached. Only a session eve itself
        // closed retires the chat: a followed stream can also end on a boundary
        // left by an earlier delivery of the same turn, and rolling over on that
        // discards the turn the person is watching run.
        const settledBase = hydrationRef.current ?? replayed;
        const events = settledBase.events;
        const settledHydration =
          session.closed === true
            ? continuationHydration(sessionId, events)
            : { ...settledBase, events, session };
        rememberReplay(replays.current, sessionId, settledHydration);
        setHydration(settledHydration);
        clearSettledRunningHint(session);
        refreshBillingQuietly();
        void refreshChats().catch(() => undefined);
        const seed = advanceWorkspaceSeed(
          workspaceSeedCursorRef.current,
          sessionId,
          settledHydration.session
        );
        if (seed.remount && !locallyRunningWorkspacesRef.current.has(open.key)) {
          await adoptExecutionCursor(seed.key);
        } else {
          workspaceSeedCursorRef.current = seed.key;
        }
      } catch (cause) {
        if (!current()) return;
        {
          replayFailed = true;
          const status = (cause as { status?: unknown } | null)?.status;
          traceReplay({ replay_step: "open", status: "failed", reason: typeof status === "number" ? "http" : "error",
            error_name: traceErrorName(cause), duration_ms: sinceReplayStart(),
            ...(typeof status === "number" && Number.isSafeInteger(status) && status >= 0 ? { http_status: status } : {}),
            ...streamReadsSince(sessionId, readsAtStart), ...traceEnvironment() });
        }
        if (verifyingAccess && cause instanceof ApiError && [401, 403, 404].includes(cause.status)) {
          // This is an authoritative permission denial, not a stream failure.
          // Revoke the reader and fence any late history or metadata response.
          chatOpenPerformance.current.fail(sessionId);
          cancelStoredTranscriptLoad();
          chatNavigationGeneration.current += 1;
          chatAccess.current.delete(sessionId);
          historicalTranscripts.current.delete(JSON.stringify([tenantAtStart, sessionId]));
          chatLogs.current.delete(tenantAtStart, sessionId);
          setHistoricalTranscript(null);
          openChatIdRef.current = null;
          openRef.current = null;
          setOpen(null);
          setHydration(null);
          setSessionError(sessionErrorFrom(cause));
          return;
        }
        // Keep an already-open transcript on screen if its quiet refresh
        // fails. The next navigation or explicit retry will revalidate it;
        // replacing it with an error card makes a successful cache look broken.
        // A workspace following a lost stream reads this to follow again.
        if (stopReadForAuth(sessionId, cause)) {
          setHydrationError(messageFor(cause));
          return;
        }
        if (cached !== undefined) {
          setFailedReplays(count => count + 1);
          if (replayOpeningRef.current.pending && replayOpeningRef.current.revalidatingCache) {
            setHydrationError(messageFor(cause));
          }
          return;
        }
        // A chat that cannot be replayed is this chat's problem, not the
        // console's: say so where the transcript would be, and leave the rest
        // of the sidebar usable rather than mounting an empty transcript that
        // reads like a chat with nothing in it.
        // Saved history and drafts keep their mounted reader when controls fail.
        if (!replayLoaded) setInitialReplayPending(true);
        setHydrationError(messageFor(cause));
      }
    })();
    return () => {
      // Leaving mid-replay is not a failure, but it is why no release followed.
      if (live && !sendsReleased && !replayFailed && !dropped.signal.aborted) {
        traceReplay({ replay_step: "open", status: "stopped", reason: "aborted", duration_ms: sinceReplayStart(),
          ...streamReadsSince(sessionId, readsAtStart) });
      }
      live = false;
      dropped.abort();
    };
  }, [open, getToken, attempt, tenantKey, refreshBillingQuietly, refreshChats, openChat, draftHandoff, cancelStoredTranscriptLoad, setHistoricalTranscript, stopReadForAuth]);

  /**
   * Reads the open chat's log. The first read places every entry and brings
   * the newest bodies; later reads apply only changes after the log's head.
   * Older bodies load only when the person asks for them, never in a loop.
   * The one exception is "context": a continued chat whose fresh context read
   * failed reads older bodies until its model context is covered.
   */
  const loadChatLogTranscript = useCallback(async (
    operation: "sync" | "retry" | "older" | "context",
    context?: HistoricalContextScope,
    /** For "older": a saved reading line the read should reach. */
    anchorMessageKey?: string
  ): Promise<boolean> => {
    const mode = operation === "retry" ? "sync" : operation;
    const sessionId = visibleSessionIdRef.current;
    if (sessionId === null) return false;
    if (operation === "retry") retryReadAuth();
    else if (readAuthFailureRef.current?.scope === JSON.stringify([tenantKey, sessionId])) return false;
    if (context !== undefined) chatLogContext.current = { sessionId, scope: context };
    const derive = (log: ChatLogState) => chatLogTranscript(log, {
      sessionId,
      tenantKey,
      ...(chatLogContext.current?.sessionId === sessionId ? { prepareContext: chatLogContext.current.scope } : {})
    });
    const held = storedTranscriptLoad.current;
    if (mode === "older" && held?.currentProofKey !== undefined) {
      requestedCurrentProof.current.delete(held.currentProofKey);
      held.controller.abort();
      storedTranscriptLoad.current = null;
    } else if (held !== null) {
      if (mode === "sync" && context === undefined) chatLogCatchUpRequested.current = true;
      if (mode === "context") chatLogContextRequested.current = true;
      return false;
    }
    const known = chatLogs.current.get(tenantKey, sessionId);
    const current = historicalTranscriptRef.current;
    // An automatic catch-up must not replace the failed first open with a
    // skeleton and a fresh retry budget. Leave that decision to "Try again".
    if (known === undefined && operation !== "retry" && current?.sessionId === sessionId
      && current.tenantKey === tenantKey && current.phase === "retryable_failure") return false;
    if (mode === "context" && context === undefined) return false;
    if (mode !== "context" && context !== undefined && known !== undefined) {
      // Preparing model context reuses loaded entries and never reads older ones.
      const prepared = derive(known);
      if (historicalTranscriptRef.current !== prepared) setHistoricalTranscript(prepared);
      return true;
    }
    const claim = storedTranscriptLoads.current.begin(sessionId, tenantKey);
    const early = initialHistoryRead.current;
    const prefetched = early?.sessionId === sessionId && early.tenantKey === tenantKey && early.log !== undefined ? early : null;
    if (prefetched !== null) initialHistoryRead.current = null;
    const action: StoredTranscriptLoad = { controller: prefetched?.controller ?? new AbortController(), claim, context };
    storedTranscriptLoad.current = action;
    const isCurrent = () => storedTranscriptLoad.current === action
      && storedTranscriptLoads.current.isCurrent(action.claim, visibleSessionIdRef.current, tenantKeyRef.current)
      && transcriptOwnerRef.current === transcriptOwner
      && chatVisibleRef.current;
    const signal = action.controller.signal;
    const request = { sessionId, getToken, signal };
    const publish = (next: HistoricalTranscriptState) => {
      if (!isCurrent()) { dispatchChatTrace(sessionId, { phase: "history", reason: "stale", status: "stopped" }); return; }
      if (historicalTranscriptRef.current === next) return;
      dispatchChatTrace(sessionId, { phase: "history", reason: "accepted", message_count: next.messages.length, history_complete: next.phase === "beginning" });
      setHistoricalTranscript(next);
    };
    const showLoading = () => {
      const current = historicalTranscriptRef.current;
      publish(beginHistoricalTranscriptLoad(current?.sessionId === sessionId && current.tenantKey === tenantKey
        ? current : initialHistoricalTranscript(sessionId, tenantKey)));
    };
    const remember = (log: ChatLogState) => {
      chatLogs.current.set(tenantKey, sessionId, log);
    };
    let repairing = false;
    try {
      let log: ChatLogState;
      if (known === undefined) {
        showLoading();
        const opened = await prefetched?.log;
        signal.throwIfAborted();
        // The skeleton is on screen, so a failing open gives up after a few
        // tries and offers "Try again" instead of loading indefinitely.
        const response = opened ?? await recoverChatRead(
          () => fetchChatLogOpen({ ...request, openPerformance: chatOpenPerformance.current }), signal,
          waitForChatReadRecovery, CHAT_OPEN_READ_ATTEMPTS);
        log = await recoverChatRead(() => openChatLog(response, request), signal,
          waitForChatReadRecovery, CHAT_OPEN_READ_ATTEMPTS);
      } else if (mode === "older") {
        showLoading();
        const anchor = anchorMessageKey === undefined ? undefined : chatLogEntryKeyForMessage(anchorMessageKey);
        log = await recoverChatRead(() => anchor === undefined
          ? loadOlderChatLog(known, request)
          : loadChatLogThrough(known, anchor, request), signal);
      } else if (mode === "context") {
        log = known;
      } else {
        log = await catchUpChatLog(known, request);
      }
      if (mode === "context" && context !== undefined) {
        let progress = log;
        log = await recoverChatRead(() => loadChatLogForContext(progress, {
          ...request, tenantKey, scope: context,
          onState: (next) => {
            progress = next;
            if (!isCurrent()) return;
            remember(next);
            publish(derive(next));
          }
        }), signal);
      }
      if (!isCurrent()) return false;
      remember(log);
      publish(derive(log));
      const needsCurrentProof = () => {
        const required = chatLogCurrentAuthority.current;
        return required?.sessionId === sessionId
          && !historicalTranscriptHasCurrentTurn(derive(log), sessionId, required.sequence, required.observedAt);
      };
      const nextRepairDelay = createHistoricalTranscriptRepairPacer();
      let previousContentRevision: string | undefined;
      let unprovenReadyReads = 0;
      while (mode === "sync" && needsCurrentProof()) {
        if (!isCurrent()) return false;
        const required = chatLogCurrentAuthority.current;
        if (required !== null) {
          action.currentProofKey = JSON.stringify([tenantKey, required.sessionId, required.sequence, required.observedAt ?? null]);
          requestedCurrentProof.current.add(action.currentProofKey);
        }
        repairing = true;
        const repair = await requestHistoricalTranscriptRepair({ recover: true, ...request,
          // One repair call can keep retrying while the chat moves on to a
          // later turn, and it is the read that would prove that turn too. A
          // failed attempt releases whichever turn is unproven now.
          onRetry: () => {
            const unproven = chatLogCurrentAuthority.current;
            if (!isCurrent() || unproven?.sessionId !== sessionId) return;
            releaseCurrentProofHold(JSON.stringify([tenantKey, unproven.sessionId, unproven.sequence, unproven.observedAt ?? null]));
          } });
        if (!isCurrent()) return false;
        const published = repair.contentRevision !== undefined && repair.contentRevision !== previousContentRevision;
        if (repair.contentRevision !== undefined) previousContentRevision = repair.contentRevision;
        if (repair.state === "ready" || published) {
          log = await catchUpChatLog(log, request);
          if (!isCurrent()) return false;
          remember(log);
          publish(derive(log));
        }
        if (!needsCurrentProof()) break;
        unprovenReadyReads = repair.state === "ready" ? unprovenReadyReads + 1 : 0;
        if (unprovenReadyReads >= 3) throw new HistoricalTranscriptRequestError(503, "history_current_unverified");
        await waitForChatReadRecovery(nextRepairDelay(repair), signal);
      }
      return mode === "sync" || log !== known;
    } catch (cause) {
      dispatchChatTrace(sessionId, { phase: "history", reason: signal.aborted ? "aborted" : !isCurrent() ? "stale" : "error", status: "failed" });
      if (signal.aborted || !isCurrent()) return false;
      if (cause instanceof HistoricalTranscriptRequestError && (cause.status === 401 || cause.status === 403 || cause.status === 404)) {
        stopReadForAuth(sessionId, cause);
        chatLogs.current.delete(tenantKey, sessionId);
        setHistoricalTranscript(historicalTranscriptAfterLoadFailure(initialHistoricalTranscript(sessionId, tenantKey), null));
        return false;
      }
      if (stopReadForAuth(sessionId, cause)) return false;
      // A missed catch-up keeps what is drawn; the next trigger reads the same changes.
      if (known !== undefined && mode === "sync") {
        const saved = derive(chatLogs.current.get(tenantKey, sessionId) ?? known);
        publish(repairing ? historicalTranscriptAfterLoadFailure(saved, null) : saved);
        return false;
      }
      // Publish to the ref before draining catch-ups in finally, even when
      // React has not rendered the failure yet.
      const previous = historicalTranscriptRef.current;
      setHistoricalTranscript(previous === null
        ? previous
        : historicalTranscriptAfterLoadFailure(previous, known === undefined ? null : derive(known)));
      return false;
    } finally {
      if (storedTranscriptLoad.current === action) storedTranscriptLoad.current = null;
      if (chatLogCatchUpRequested.current && !signal.aborted) {
        chatLogCatchUpRequested.current = false;
        void loadChatLogTranscript("sync");
      } else if (chatLogContextRequested.current && !signal.aborted) {
        chatLogContextRequested.current = false;
        const requested = chatLogContext.current;
        if (requested !== null && requested.sessionId === visibleSessionIdRef.current) {
          void loadChatLogTranscript("context", requested.scope);
        }
      }
    }
  }, [getToken, releaseCurrentProofHold, setHistoricalTranscript, tenantKey, transcriptOwner, retryReadAuth, stopReadForAuth]);

  /**
   * Moves the open chat onto a session that continues it, as an agent's next
   * run does. The workspace, its scroll position and the loaded log stay; the
   * new session's replay and a log catch-up follow as for any running chat.
   */
  const continueOpenChatInPlace = useCallback((agentId: string, from: OpenChat, direct: Awaited<ReturnType<typeof getChatBootstrap>>) => {
    const chat = direct.chat;
    if (chat === null || from.sessionId === null || !chatLogs.current.adopt(tenantKey, from.sessionId, chat.id)) return;
    const next: OpenChat = {
      ...from,
      sessionId: chat.id,
      status: chat.status,
      runSequence: chat.runSequence,
      priorSessionIds: mergePriorSessionIds(chat.id, chat.priorSessionIds, from.priorSessionIds, [from.sessionId]),
      ignoreReplayCursor: undefined
    };
    // A read still running for the old session would publish its transcript
    // after the move, under a session that is no longer on screen.
    cancelStoredTranscriptLoad();
    chatAccess.current.set(chat.id, direct);
    directChats.current.set(chat.id, chat);
    replays.current.delete(from.sessionId);
    openChatIdRef.current = chat.id;
    openRef.current = next;
    addressedSessionIdRef.current = chat.id;
    visibleSessionIdRef.current = chat.id;
    rememberOpenChat(chat.id);
    if (userId) rememberAgentConversation(window.localStorage, tenantKey, userId, agentId, chat.id);
    const log = chatLogs.current.get(tenantKey, chat.id);
    // The same entries keep their message keys under the new session, so
    // React keeps every row and the reading line keeps its anchor.
    if (log !== undefined) setHistoricalTranscript(chatLogTranscript(log, { sessionId: chat.id, tenantKey }));
    setAutomationConversation((held) => held?.tenant === tenantKey && held.agentId === agentId && held.sessionId === from.sessionId
      ? { ...held, sessionId: chat.id } : held);
    setStartedSessionId(null);
    setRolled(null);
    workspaceSeedCursorRef.current = `${next.key}:0`;
    setHydration({ session: { sessionId: chat.id, streamIndex: 0 }, events: [] });
    setInitialReplayPending(true);
    shellSessionMoves.current.add(JSON.stringify([from.sessionId, chat.id]));
    setOpen(next);
    chatLogFollowsSession.current = chat.id;
  }, [cancelStoredTranscriptLoad, setHistoricalTranscript, setHydration, tenantKey, userId]);
  chatLogMoves.current = { catchUp: () => loadChatLogTranscript("sync"), continueInPlace: continueOpenChatInPlace };

  const refreshedSettledHistory = useRef(new Set<string>());
  /** Catches the open chat's log up, preparing the model context `context` needs. */
  const loadStoredTranscript = useCallback(
    (context?: HistoricalContextScope) => loadChatLogTranscript("sync", context), [loadChatLogTranscript]);

  const refreshStoredTranscriptAfterTerminalActivity = useCallback(async (activity: ChatTerminalActivity) => {
    const refresh = ++terminalActivityRefresh.current;
    // The settled turn can reach the log just after its stream ends, so a
    // few cheap catch-ups follow it. None restarts the read or drops rows.
    const baselineHead = chatLogs.current.get(activity.tenantKey, activity.sessionId)?.headSeq;
    for (const delay of [0, 200, 500, 1_000, 2_000]) {
      if (delay > 0) await waitForHistoricalTranscript(delay);
      if (
        refresh !== terminalActivityRefresh.current
        || activity.tenantKey !== tenantKeyRef.current
        || activity.sessionId !== visibleSessionIdRef.current
        || !chatVisibleRef.current
      ) return;
      await loadChatLogTranscript("sync");
      const head = chatLogs.current.get(activity.tenantKey, activity.sessionId)?.headSeq;
      const loaded = historicalTranscriptRef.current;
      if (activity.turnId === undefined
        ? head !== undefined && (baselineHead === undefined || head > baselineHead)
        : loaded?.sessionId === activity.sessionId
          && loaded.messages.some((message) => message.metadata?.turnId === activity.turnId)) return;
    }
  }, [loadChatLogTranscript]);
  /** Re-read completed turns when another tab settles this open chat. */
  useEffect(() => {
    let active = true;
    const refreshTerminalTranscript = (activity: ChatTerminalActivity) => {
      if (active) void refreshStoredTranscriptAfterTerminalActivity(activity);
    };
    refreshTerminalTranscriptRef.current = refreshTerminalTranscript;
    const refreshForActivity = (activity: ChatTerminalActivity | null) => {
      if (
        !active
        || activity === null
        || activity.tenantKey !== tenantKeyRef.current
        || activity.sessionId !== visibleSessionIdRef.current
      ) return;
      void refreshStoredTranscriptAfterTerminalActivity(activity);
      void refreshChats().catch(() => undefined);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== CHAT_TERMINAL_ACTIVITY_KEY) return;
      refreshForActivity(parseChatTerminalActivity(event.newValue));
    };
    window.addEventListener("storage", onStorage);
    refreshForActivity(readChatTerminalActivity());
    return () => {
      active = false;
      if (refreshTerminalTranscriptRef.current === refreshTerminalTranscript) {
        refreshTerminalTranscriptRef.current = null;
      }
      terminalActivityRefresh.current += 1;
      window.removeEventListener("storage", onStorage);
    };
  }, [refreshChats, refreshStoredTranscriptAfterTerminalActivity]);

  /**
   * Reads the newest stored page as soon as a chat opens, and
   * again whenever the state is reset to idle: opening the chat can cancel a
   * read this effect already started, and the reset alone restarts nothing.
   */
  useEffect(() => {
    const sessionId = addressedSessionIdRef.current;
    if (!chatVisible || sessionId === null) return;
    const current = historicalTranscriptRef.current;
    const indexed = directChats.current.get(sessionId);
    // Metadata may arrive after a readable saved page. Revalidate once per
    // settled revision missing current authority, without holding its paint.
    const settledKey = JSON.stringify([tenantKey, sessionId, indexed?.runSequence, indexed?.updatedAt]);
    if (current?.sessionId === sessionId && current.tenantKey === tenantKey
      && (current.phase === "beginning" || current.phase === "loaded") && !current.incomplete
      && storedTranscriptLoad.current === null
      && indexed !== undefined && (indexed.runSequence > 0 || indexed.messageCount > 0
        || (hydration?.session.sessionId === sessionId && (hydration.session.streamIndex ?? 0) > 0)
        || current.turns.some(turn => turn.sourceSessionId === sessionId && turn.payload.agentReply !== true
          && (turn.sourceTurnSequence ?? turn.turnSequence) === indexed.runSequence))
      && indexed.status !== "running" && indexed.status !== "queued" && indexed.status !== "waiting"
      && !historicalTranscriptHasCurrentTurn(current, sessionId, indexed.runSequence, indexed.updatedAt)
      && !refreshedSettledHistory.current.has(settledKey)) {
      refreshedSettledHistory.current.add(settledKey);
      void loadChatLogTranscript("sync");
      return;
    }
    if (current !== null
      && current.sessionId === sessionId
      && current.tenantKey === tenantKey
      && current.phase !== "idle") {
      return;
    }
    void loadStoredTranscript();
  }, [addressedSessionId, chatVisible, historicalTranscriptState, hydration?.session.sessionId,
    hydration?.session.streamIndex, loadChatLogTranscript, loadStoredTranscript, open, tenantKey, cancelStoredTranscriptLoad, setHistoricalTranscript]);

  /** A chat moved onto a continuing session catches its log up once the move renders. */
  useEffect(() => {
    if (addressedSessionId === null || chatLogFollowsSession.current !== addressedSessionId) return;
    chatLogFollowsSession.current = null;
    void loadChatLogTranscript("sync");
  }, [addressedSessionId, loadChatLogTranscript]);

  /** A tab coming back to the front catches the open chat's log up. */
  useEffect(() => {
    if (!chatVisible) return;
    const catchUp = () => {
      if (document.visibilityState === "hidden") return;
      const sessionId = visibleSessionIdRef.current;
      if (sessionId === null || !chatLogs.current.has(tenantKeyRef.current, sessionId)) return;
      void loadChatLogTranscript("sync");
    };
    window.addEventListener("focus", catchUp);
    document.addEventListener("visibilitychange", catchUp);
    return () => {
      window.removeEventListener("focus", catchUp);
      document.removeEventListener("visibilitychange", catchUp);
    };
  }, [chatVisible, loadChatLogTranscript]);


  /**
   * Re-read the pane you just opened. Channel activity counts move as chats
   * arrive, and the rest of the panes load beside the chat rather than before
   * it, so opening one is where a read that was still in flight (or failed
   * behind the chat) is caught up on, instead of showing the empty defaults the
   * console started with.
   */
  useEffect(() => {
    let live = true;
    // Held out here so a read that a newer one has replaced reports neither its
    // answer nor its failure.
    let fresh: (() => boolean) | null = null;
    void (async () => {
      try {
        // The error a pane read left belongs to that read; opening a pane is a
        // fresh attempt, so it does not inherit the last one's failure.
        if (view !== "chats") setPaneError(null);
        if (view === "automations") setAutomationsListError(null);
        switch (view) {
          case "chats":
            return;
          case "connections": {
            // Accounts this session already verified for this workspace stay on
            // screen while they are re-read; only a first open shows the skeleton.
            // A sign-in finished in a chat since the shown accounts were read
            // makes them stale: they may say Connect for an app now connected.
            // Any other connection write only drops the cache, so they stay.
            const verified = verifiedExternalRef.current;
            const cached = peekQuery<ConnectionsResponse>(["connections"]);
            const changes = accountChangeCount();
            const stale = shownAccountChangesRef.current !== changes;
            setInventoryStale(stale);
            if (stale || verified?.tenantKey !== tenantKeyRef.current || verified.inventory.status !== "ready"
              || cached === undefined || cached.external.status !== "ready") {
              setConnectionsLoaded(false);
            } else if (cached !== verified.answer) {
              setConnections(cached.connections);
              setExternal(cached.external);
              setGitHubConnection(cached.github);
              setCanManageRules(cached.canManage);
              verifiedExternalRef.current = {
                tenantKey: verified.tenantKey, inventory: cached.external, answer: cached,
                answerAt: Date.now() - (queryAgeMs(["connections"]) ?? 0), accountChanges: changes
              };
            }
            // Plugins shows members and the workspace name, so load them alongside the accounts.
            void getOrganization().then(next => { if (live) setOrganization(next); }).catch(() => undefined);
            const freshChannels = claimPaneRead("channels");
            const freshConnections = claimPaneRead("connections");
            let connectionFailed = false;
            void listChannels().then((next) => {
              if (!live || !freshChannels()) return;
              setChannels(next);
            }).catch((cause) => {
              if (live && freshChannels() && !connectionFailed) setPaneError(messageFor(cause));
            });
            const connectionsStarted = performance.now();
            // The answer belongs to the workspace this read started in, never to
            // one the person switched to while it was in flight.
            const readTenantKey = tenantKeyRef.current;
            const readAccountChanges = accountChangeCount();
            let connectionAttempts = 1;
            // request() already retries server and network failures, but not a
            // browser timeout: a stalled read often succeeds on the next try.
            // The first attempt joins a read already started for this page
            // (changing workspace drops every request in flight); the retry
            // starts over rather than rejoin the stalled one.
            void listConnections().catch((cause: unknown) => {
              if (connectionReadFailureReason(cause) !== "timeout") return Promise.reject(cause);
              connectionAttempts++;
              return listConnections({ fresh: true });
            }).then((next) => {
              if (!live || !freshConnections() || tenantKeyRef.current !== readTenantKey) return;
              setConnections(next.connections);
              setExternal(next.external);
              verifiedExternalRef.current = {
                tenantKey: readTenantKey, inventory: next.external, answer: next,
                answerAt: Date.now(), accountChanges: readAccountChanges
              };
              shownAccountChangesRef.current = readAccountChanges;
              setGitHubConnection(next.github);
              setCanManageRules(next.canManage);
              setConnectionsLoaded(true);
            }).catch((cause) => {
              if (!live || !freshConnections() || tenantKeyRef.current !== readTenantKey) return;
              reportConnectionReadFailure("plugins_page", cause, connectionsStarted, connectionAttempts);
              const verified = verifiedExternalRef.current;
              // Only while no chat sign-in has finished since they were read.
              if (verified?.tenantKey === readTenantKey && verified.inventory.status === "ready"
                && verified.accountChanges === accountChangeCount()) {
                // Keep the accounts this session already confirmed; the next open
                // refreshes them. No error is shown for this read, so a channels
                // failure in the same open still reports its own.
                setExternal(verified.inventory);
                setConnectionsLoaded(true);
                return;
              }
              connectionFailed = true;
              setExternal({ status: "failed", message: "Connection status unavailable. Open Plugins again to retry." });
              setGitHubConnection(null);
              setConnectionsLoaded(true);
              // A browser timeout carries the browser's own wording, such as "signal timed out".
              setPaneError(connectionReadFailureReason(cause) === "timeout" ? "This is taking longer than expected. Try again." : messageFor(cause));
            });
            return;
          }
          case "instructions": {
            fresh = claimPaneRead("instructions");
            const next = await getInstructions();
            if (live && fresh()) setInstructions(next);
            return;
          }
          case "skills": {
            const freshSkills = claimPaneRead("skills");
            fresh = freshSkills;
            const next = await listSkills();
            if (!live || !freshSkills()) return;
            setSkills(next.skills);
            setSkillLimits(next.limits);
            setSkillsPermissions({ canManage: next.canManage, readOnlyReason: next.readOnlyReason });
            return;
          }
          case "automations": {
            void getOrganization().then(next => { if (live) setOrganization(next); }).catch(() => undefined);
            fresh = claimPaneRead("automations");
            const next = await listAgents();
            if (live && fresh()) {
              setAutomations(next);
              setAutomationsLoaded(true);
            }
            return;
          }
          case "setup": {
            await refreshSetup();
            return;
          }
          case "billing": {
            const freshBilling = claimPaneRead("billing");
            fresh = freshBilling;
            const next = await getBilling();
            if (live && freshBilling()) setBilling(next);
            return;
          }
          case "models": {
            await refreshModelAccount(true);
            return;
          }
          case "environment": {
            // The pane reads its own list; the directory only names who changed
            // each variable, so a failed read leaves names unresolved, not an error.
            void getOrganization().then(next => { if (live) setOrganization(next); }).catch(() => undefined);
            return;
          }
          case "organization":
          case "members": {
            const freshOrganization = claimPaneRead("organization");
            fresh = freshOrganization;
            const next = await getOrganization();
            if (live && freshOrganization()) setOrganization(next);
            return;
          }
        }
      } catch (cause) {
        if (live && (fresh === null || fresh())) {
          if (view === "automations") {
            setAutomationsLoaded(true);
            setAutomationsListError(agentErrorMessage(cause, "Agents could not be loaded. Try again."));
          } else {
            setPaneError(messageFor(cause));
          }
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [view, tenantKey, automationsRetry, claimPaneRead, refreshModelAccount, refreshSetup]);

  // An agent opens as its conversation, so the agents list and its creator need the members there too.
  useEffect(() => {
    if (!viewingAutomationConversation && !viewingAgentCreation) return;
    let live = true;
    void getOrganization().then(next => { if (live) setOrganization(next); }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [viewingAutomationConversation, viewingAgentCreation]);

  /** Load choices on both surfaces that let the user select a model. */
  useEffect(() => {
    if ((view !== "chats" && view !== "automations") || model !== null) return;
    let live = true;
    const fresh = claimPaneRead("model");
    void getModel().then((next) => {
      storedModel.current = next;
      if (live && fresh()) setModel(next);
    }).catch((cause) => {
      if (live && fresh()) setPaneError(messageFor(cause));
    });
    return () => {
      live = false;
    };
  }, [view, model, claimPaneRead]);

  const onChatUpdate = useCallback(
    (draftKey: string, sessionId: string, title: string | null, preview: string | null, content: string | null) => {
      // A replacement session can finish and update its sidebar row while
      // /continue is still in flight. Only that confirmation may move the
      // address from an established session to its replacement.
      if (openRef.current?.key === draftKey
        && (visibleSessionIdRef.current === null || visibleSessionIdRef.current === sessionId)) {
        setStartedSessionId(sessionId);
        rememberOpenChat(sessionId);
      }
      // Resolves only when the row has it, so a caller holding a title it has
      // not spent yet can tell a save that landed from one that did not.
      return saveChat(sessionId, title, preview, content)
        .then(async () => {
          await refreshChats();
        })
        .catch((cause: unknown) => {
          setError(messageFor(cause));
          throw cause instanceof Error ? cause : new Error(messageFor(cause));
        });
    },
    [refreshChats]
  );

  /**
   * Records a chat the moment eve gives it a session, so the sidebar lists it
   * before its first turn has settled.
   */
  const fileStartedChat = useCallback(
    (sessionId: string) => {
      void saveChat(sessionId, null, null)
        .then(() => refreshChats())
        .catch((cause: unknown) => setError(messageFor(cause)));
    },
    [refreshChats]
  );

  // Renames of one agent save in order, and only the newest one's reply is applied.
  const agentRenames = useRef(new Map<string, { latest: number; queue: Promise<unknown> }>());
  const onRenameAgent = useCallback((agentId: string, name: string) => {
    const previous = automations.find((agent) => agent.agentId === agentId);
    if (previous === undefined) return;
    commitAutomations((current) => current.map((agent) => agent.agentId === agentId ? { ...agent, name } : agent));
    const pending = agentRenames.current.get(agentId);
    const turn = (pending?.latest ?? 0) + 1;
    const save = (pending?.queue ?? Promise.resolve()).catch(() => undefined).then(() => renameAgent(agentId, name));
    agentRenames.current.set(agentId, { latest: turn, queue: save });
    const current = () => agentRenames.current.get(agentId)?.latest === turn;
    void save
      .then((saved) => {
        if (!current()) return;
        commitAutomations((list) => list.map((agent) => agent.agentId === agentId
          ? { ...keepListedConversation(saved, agent), creatorId: saved.creatorId ?? agent.creatorId } : agent));
      })
      .catch((cause: unknown) => {
        if (!current()) return;
        // A refused rename puts the saved name back.
        commitAutomations((list) => list.map((agent) => agent.agentId === agentId && agent.name === name
          ? { ...agent, name: previous.name } : agent));
        showToast(agentErrorMessage(cause, "This agent could not be renamed. Try again."), "error");
      })
      .finally(() => {
        if (current()) agentRenames.current.delete(agentId);
      });
  }, [automations, commitAutomations, showToast]);

  // Colour and character picks of one agent save in order; a refused pick goes back to the last saved look.
  const agentTones = useRef(new Map<string, { latest: number; queue: Promise<void>; saved: string | undefined }>());
  const onChangeAgentAvatar = useCallback((agentId: string, change: AgentAvatarChange) => {
    const previous = automations.find((agent) => agent.agentId === agentId);
    if (previous === undefined) return;
    const avatarPath = automationAgentAvatarPath(change.avatarTone ?? agentAvatarTone(previous.avatarPath),
      change.avatarShape ?? agentAvatarShape(previous.avatarPath));
    commitAutomations((current) => current.map((agent) => agent.agentId === agentId ? { ...agent, avatarPath } : agent));
    const state = agentTones.current.get(agentId) ?? { latest: 0, queue: Promise.resolve(), saved: previous.avatarPath };
    agentTones.current.set(agentId, state);
    const turn = ++state.latest;
    const save = state.queue.then(() => setAgentAvatar(agentId, change));
    state.queue = save.then((saved) => { state.saved = saved.avatarPath; }, () => undefined);
    void save
      .then((saved) => {
        if (state.latest !== turn) return;
        commitAutomations((list) => list.map((agent) => agent.agentId === agentId
          ? { ...keepListedConversation(saved, agent), creatorId: saved.creatorId ?? agent.creatorId } : agent));
      })
      .catch((cause: unknown) => {
        if (state.latest !== turn) return;
        commitAutomations((list) => list.map((agent) => agent.agentId === agentId && agent.avatarPath === avatarPath
          ? { ...agent, avatarPath: state.saved } : agent));
        showToast(agentErrorMessage(cause, "This agent's look could not be changed. Try again."), "error");
      })
      .finally(() => {
        if (state.latest === turn) agentTones.current.delete(agentId);
      });
  }, [automations, commitAutomations, showToast]);

  const onRenameChat = useCallback(
    (sessionId: string, title: string) => {
      const previous = chatList.chats.find((c) => chatIdOf(c) === sessionId)?.title ?? null;
      setChatList((current) => ({
        ...current,
        chats: current.chats.map((c) => (chatIdOf(c) === sessionId ? { ...c, title } : c))
      }));
      void renameChat(sessionId, title)
        .then(() => refreshChats())
        .catch((cause: unknown) => {
          // A refused rename puts the saved title back.
          setChatList((current) => ({
            ...current,
            chats: current.chats.map((c) =>
              chatIdOf(c) === sessionId && c.title === title ? { ...c, title: previous } : c
            )
          }));
          setError(messageFor(cause));
        });
    },
    [chatList.chats, refreshChats]
  );

  const onDeleteChat = useCallback(
    (sessionId: string) => {
      void deleteChat(sessionId)
        .then(async () => {
          const list = await refreshChats();
          // The deleted chat can be the one on screen, and a workspace mounted
          // on a chat the sidebar no longer lists is a dead end: the next chat
          // takes its place, or a fresh draft when it was the last one.
          if (open === null || open.sessionId !== sessionId) return;
          const next = list.find((chat) => chatIdOf(chat) !== sessionId);
          openChat(
            next === undefined
              ? draftChat()
              : { key: chatIdOf(next), sessionId: chatIdOf(next), priorSessionIds: next.priorSessionIds, status: next.status, runSequence: next.runSequence }
          );
        })
        .catch((cause: unknown) => setError(messageFor(cause)));
    },
    [refreshChats, open, openChat]
  );

  const onArchiveChat = useCallback(
    (sessionId: string, archived: boolean) => {
      // Archiving takes the row out of Recents at once; a refused one brings it back.
      // The open chat stays open: archiving tidies the list, it does not close anything.
      if (archived) {
        setChatList((current) => ({ ...current, chats: current.chats.filter((c) => chatIdOf(c) !== sessionId) }));
      }
      void archiveChat(sessionId, archived)
        .then(() => {
          showToast(archived ? "Chat archived" : "Chat unarchived", "success");
          return refreshChats();
        })
        .catch((cause: unknown) => {
          void refreshChats();
          setError(messageFor(cause));
        });
    },
    [refreshChats, showToast]
  );

  /**
   * OAuth finishes in a provider tab, not the original session stream. Replay
   * the durable tail once the authorization card observes the completed grant
   * so a parked turn and its transcript settle in this tab too.
   */
  const refreshAuthorization = useCallback(() => {
    setAttempt((current) => current + 1);
  }, []);

  /**
   * Rebinds a disconnected workspace to the durable session and replays its
   * whole history. Any previous rollover was repaired by the merge above, so
   * the live session is now the base a future rollover must map from.
   */
  const replayDroppedTurn = useCallback((draftKey: string, sessionId: string, liveHydration: ChatHydration, settledSequence?: number) => {
    const currentOpen = openRef.current;
    if (currentOpen?.key !== draftKey) return;
    const local = locallyRunningWorkspacesRef.current.get(draftKey);
    const settledLocal = settledSequence !== undefined && local?.sessionId === sessionId
      && local.sequence !== undefined && local.sequence <= settledSequence;
    // The probe has confirmed this owned turn's durable boundary. A new send
    // awaiting acceptance has no sequence and must keep its mounted hook.
    if (settledLocal) {
      locallyRunningWorkspacesRef.current.delete(draftKey);
      workspaceSeedCursorRef.current = "";
    }
    rememberReplay(replays.current, sessionId, liveHydration);
    const indexedChat = chatsRef.current.find((chat) => chatIdOf(chat) === sessionId);
    const rolloverPriors = rolled?.to === sessionId ? rolled.priorSessionIds : undefined;
    setOpen({
      ...currentOpen,
      sessionId,
      // The live snapshot is the safe replay prefix even if the chat index has
      // already observed settlement. Read the durable tail before remounting.
      status: "running",
      runSequence: indexedChat?.runSequence,
      ignoreReplayCursor: false,
      priorSessionIds: mergePriorSessionIds(
        sessionId,
        indexedChat?.priorSessionIds,
        currentOpen.priorSessionIds,
        rolloverPriors,
        [currentOpen.sessionId]
      )
    });
    openChatIdRef.current = sessionId;
    setRolled(null);
    // Keep the live answer mounted while the durable replay catches up. The
    // workspace requesting this replay already owns the matching draft key,
    // including when Eve moved that live turn into a continuation session.
    setAttempt((current) => current + 1);
  }, [rolled]);

  /**
   * Saves the model this member's turns run on. It is applied here first so the
   * picker moves with the click, then replaced by what the server stored.
   */
  const writeModel = useCallback(
    (apply: (current: ModelInfo) => ModelInfo, save: () => Promise<ModelInfo>) => {
      setModel((current) => (current === null ? current : apply(current)));
      const fresh = claimPaneRead("model");
      const choice = ++modelChoiceWrite.current;
      const done = modelWrites.current.then(async () => {
        try {
          const saved = await save();
          storedModel.current = saved;
          modelWriteFailure.current = null;
          if (choice === modelChoiceWrite.current) {
            // A successful member choice is newer than every model read that
            // started before it was stored. Invalidate those reads before
            // committing it, otherwise a recovery response can strand the
            // picker even though this choice is already durable.
            paneReads.current.model += 1;
            setModel(saved);
          }
        } catch (cause: unknown) {
          // A pick the server refused is not what the next turn would run on,
          // so the picker goes back to the stored model and the failure waits
          // here for a send that queued behind this write. Re-reading can fail
          // too, and then the last model the server owned up to is what the
          // picker is put back to, so it never keeps naming a rejected pick. A
          // read that has since been superseded may not touch the picker at
          // all, and then the failure stays owed to every send, because what
          // the picker names is not this write's to know.
          setError(messageFor(cause));
          const loaded = await getModel().catch(() => null);
          if (loaded !== null) storedModel.current = loaded;
          const back = loaded ?? storedModel.current;
          const restored = back !== null && fresh();
          if (restored) setModel(back);
          modelWriteFailure.current = { message: messageFor(cause), shown: restored };
        }
      });
      modelWrites.current = done;
      void done;
    },
    [claimPaneRead]
  );
  const onChooseModel = useCallback(
    (next: string) => writeModel((current) => ({ ...current, model: next }), () => chooseModel(next)),
    [writeModel]
  );
  const onChooseReasoningEffort = useCallback(
    (next: string) => writeModel(
      (current) => ({ ...current, reasoningEffort: next }),
      () => chooseReasoningEffort(next)
    ),
    [writeModel]
  );

  /**
   * Waits for a pick that has not been stored yet. The router reads the stored
   * choice, so a member who picks a model and sends in the same breath would
   * otherwise get that turn on the model they just moved away from.
   */
  const settleModel = useCallback(async () => {
    await modelWrites.current;
    const failure = modelWriteFailure.current;
    if (failure === null) return;
    // Told once, as long as the picker has been put back to the stored model,
    // so the send after this one is about a model the member can actually see.
    if (failure.shown) modelWriteFailure.current = null;
    throw new Error(failure.message);
  }, []);

  /**
   * Resolves browser-held drafts against the server receipt written before
   * dispatch. Rejection is terminal. Expiry only hides the optimistic row,
   * because Eve can still publish an accepted session after that time limit.
   */
  const refreshPendingDrafts = useCallback(async () => {
    const tenant = tenantKeyRef.current;
    const owner = draftOwnerRef.current;
    const current = pendingDraftChatsRef.current;
    if (current.length === 0) return;
    const resolutions = await getChatDraftResolutions(current.map((draft) => draft.draftKey));
    if (tenantKeyRef.current !== tenant) return;
    for (const resolution of resolutions) {
      if (owner !== undefined && resolution.state === "accepted" && resolution.sessionId !== undefined) {
        const draft = current.find(candidate => candidate.draftKey === resolution.draftKey);
        if (draft?.message.agentInvocation === true && draft.message.settled !== true) continue;
        await moveComposerDraft(owner, resolution.draftKey, resolution.sessionId);
      }
    }
    if (tenantKeyRef.current !== tenant || draftOwnerRef.current !== owner) return;
    const byDraftKey = new Map(resolutions.map((resolution) => [resolution.draftKey, resolution]));
    const now = Date.now();
    const retired = new Set<string>();
    const hidden = new Set<string>();
    let changed = false;
    const next = pendingDraftChatsRef.current.flatMap((draft) => {
      if (draft.message.agentInvocation === true && draft.message.settled !== true) return [draft];
      if (draftHandoffs.current.has(draft.draftKey) || queuePreparingKeysRef.current.has(draft.draftKey)) return [draft];
      const resolution = byDraftKey.get(draft.draftKey);
      // A refused retry handoff can leave the only queue under this draft.
      // Keep its opener reachable until storage permits a fresh retry.
      if (resolution?.state !== "accepted"
        && !deliveryPendingKeysRef.current.has(draft.draftKey)
        && readQueue(draft.sessionId, draft.draftKey).length > 0) return [draft];
      if (resolution?.state === "rejected" && draft.sessionId === undefined) {
        changed = true;
        retired.add(draft.draftKey);
        return [];
      }
      // A receipt lease can expire while the live workspace is still uploading
      // the first message's files. Keep that workspace until its dispatch
      // settles so it can accept the message or restore a refused submission.
      if ((resolution === undefined || resolution.state === "expired")
        && deliveryPendingKeysRef.current.has(draft.draftKey)) return [draft];
      if (resolution?.state === "expired" && draft.sessionId === undefined) {
        if (draft.recoveryOnly === true) return [draft];
        const sentAt = draft.createdAt === undefined ? Number.NaN : Date.parse(draft.createdAt);
        if (Number.isFinite(sentAt) && now - sentAt < DRAFT_REGISTRATION_GRACE_MS) {
          // Re-registering revives an expired receipt, so a sweep read inside
          // the send's own grace window is stale, not a verdict on the send.
          return [draft];
        }
        changed = true;
        hidden.add(draft.draftKey);
        return [{ ...draft, recoveryOnly: true }];
      }
      if (resolution?.state === "accepted" && resolution.sessionId !== undefined) {
        if (deliveryPendingKeysRef.current.has(draft.draftKey) || queuePreparingKeysRef.current.has(draft.draftKey)) return [draft];
        settleAcceptedDraft(draft.draftKey, draft.submittedText ?? draft.message.text, resolution.sessionId);
        if (draft.sessionId === resolution.sessionId && draft.recoveryOnly !== true) return [draft];
        changed = true;
        const { recoveryOnly: _recoveryOnly, ...recoverable } = draft;
        return [{ ...recoverable, sessionId: resolution.sessionId }];
      }
      const createdAt = draft.createdAt === undefined ? Number.NaN : Date.parse(draft.createdAt);
      if (resolution === undefined
        && Number.isFinite(createdAt)
        && now - createdAt >= DRAFT_REGISTRATION_GRACE_MS) {
        // Dispatch waits for registration. If the server still has no receipt
        // after the grace window, this browser never handed the send to Eve.
        changed = true;
        retired.add(draft.draftKey);
        return [];
      }
      return [draft];
    });
    if (!changed) return;
    pendingDraftChatsRef.current = next;
    keepPendingDraftChats(tenant, next);
    setPendingDraftChats(next);
    for (const draftKey of retired) clearPendingChatMessage(draftKey);
    const currentOpen = openRef.current;
    if (currentOpen?.sessionId === null
      && (retired.has(currentOpen.key) || hidden.has(currentOpen.key))) openChat(draftChat());
    else if (currentOpen === null && retired.size > 0) retiredDraftLanding.current = true;
  }, [openChat]);

  const scheduleChatRefresh = useCallback((delay: number) => {
    const pending = delayedChatRefreshes.current.get(delay);
    if (pending !== undefined) window.clearTimeout(pending);
    const timer = window.setTimeout(() => {
      if (delayedChatRefreshes.current.get(delay) === timer) {
        delayedChatRefreshes.current.delete(delay);
      }
      void refreshChats().catch(() => undefined);
      void refreshPendingDrafts().catch(() => undefined);
    }, delay);
    delayedChatRefreshes.current.set(delay, timer);
  }, [refreshChats, refreshPendingDrafts]);

  /**
   * A draft can be left before Eve reports its first session id. In that gap
   * the shell cannot name a server chat yet, but the runtime still persists it.
   * Keep a local row visible at once, then re-read the index long enough to
   * replace it with the durable row without requiring a page reload.
   */
  const onSendStarted = useCallback(async (draftKey: string, pending: PendingChatMessage, options?: { registerWithSend: true }) => {
    if (retrySubmissionRef.current?.draftKey === draftKey) retrySubmissionRef.current = null;
    setRetrySubmission((current) => current?.draftKey === draftKey ? null : current);
    // This workspace is now newer than any shell hydration that started while
    // it was opening. Do not let that older read remount over the live turn.
    if (openRef.current?.key === draftKey) {
      replayGeneration.current += 1;
      setOpen((current) => current?.key === draftKey && current.ignoreReplayCursor === true
        ? { ...current, ignoreReplayCursor: false }
        : current);
    }
    forgetUnsentDraft(unsentDraftScopeRef.current, draftKey);
    if (addressedSessionId !== null || startedSessionId !== null) return;
    const current = pendingDraftChatsRef.current;
    if (!current.some((draft) => draft.draftKey === draftKey)) {
      const next = [
        ...current,
        {
          createdAt: new Date().toISOString(),
          draftKey,
          message: { ...pending, attachments: [] },
          submittedText: pending.submittedText ?? pending.text
        }
      ];
      pendingDraftChatsRef.current = next;
      keepPendingDraftChats(tenantKeyRef.current, next);
      setPendingDraftChats(next);
    }
    if (options?.registerWithSend !== true) {
      await registerChatDraft(draftKey);
      void refreshChats().catch(() => undefined);
      void refreshPendingDrafts().catch(() => undefined);
    }
    triggerChatSetupRefresh();
    for (const delay of [250, 1_000, 2_500, 4_000, 8_000, 15_000, 30_000, DRAFT_REGISTRATION_GRACE_MS]) {
      scheduleChatRefresh(delay);
    }
    return options?.registerWithSend === true;
  }, [addressedSessionId, refreshChats, refreshPendingDrafts, scheduleChatRefresh, startedSessionId, triggerChatSetupRefresh]);

  /** Removes a draft whose first message Eve rejected before accepting it. */
  const onSendRejected = useCallback(async (draftKey: string, submission?: {
    text: string;
    attachments: readonly ComposerAttachment[];
  }, deliveryId?: string, error?: string) => {
    if (tenantKeyRef.current !== tenantKey || unsentDraftScopeRef.current !== unsentDraftScope) return;
    const currentOpen = openRef.current;
    const pendingDraft = pendingDraftChatsRef.current.find((draft) => draft.draftKey === draftKey);
    // The shell can still use its draft key after Eve has started the chat.
    // Only the draft's own failed first attempt needs a fresh receipt key;
    // a refused follow-up belongs to the live workspace even before the
    // shell has replaced its draft key with the accepted session id.
    const rejectedFirstAttempt = deliveryId !== undefined
      && pendingDraft?.message.deliveryId === deliveryId;
    if (!draftKey.startsWith("draft-")
      || (!rejectedFirstAttempt && (pendingDraft?.sessionId !== undefined
        || (currentOpen?.key === draftKey && visibleSessionIdRef.current !== null)))) return;
    if (queuePreparingKeysRef.current.has(draftKey)) {
      deferredDraftRejections.current.set(draftKey, { scope: unsentDraftScope, args: [draftKey, submission, deliveryId, error] });
      return;
    }
    const retry = draftChat();
    const queueSource = [pendingDraft?.sessionId,
      currentOpen?.key === draftKey ? visibleSessionIdRef.current ?? undefined : undefined,
      draftKey].find((key): key is string => key !== undefined && readQueue(key).length > 0);
    if (queueSource !== undefined && !linkQueueForRetry(queueSource, retry.key)) {
      setError("Your queued messages could not be saved for retry. Free some browser storage and try again.");
      return;
    }
    const owner = draftOwnerRef.current;
    draftHandoffs.current.add(draftKey);
    try {
      if (owner !== undefined) {
        if (deliveryId !== undefined) await browserComposerDraftStore()?.settle(owner, deliveryId, "rejected");
        await moveComposerDraft(owner, draftKey, retry.key);
      }
      if (draftOwnerRef.current !== owner) return;
      void rejectChatDraft(draftKey).catch(() => undefined);
      const current = pendingDraftChatsRef.current;
      const next = current.filter((draft) => draft.draftKey !== draftKey);
      if (next.length !== current.length) {
        pendingDraftChatsRef.current = next;
        keepPendingDraftChats(tenantKeyRef.current, next);
        setPendingDraftChats(next);
      }
      const restored = moveDraftForRetry(draftKey, retry.key, submission);
      const recovery = { draftKey: retry.key, ...restored, error };
      retrySubmissionRef.current = recovery;
      setRetrySubmission(recovery);
      if (openRef.current?.key === draftKey && openRef.current.sessionId === null) {
        openChat(retry);
      } else if (savedUnsentDraft(unsentDraftScopeRef.current) === null) {
        window.sessionStorage.setItem(unsentDraftStorageKey(unsentDraftScopeRef.current), retry.key);
      }
    } catch (cause) {
      if (draftOwnerRef.current === owner) setSessionError(sessionErrorFrom(cause));
    } finally {
      draftHandoffs.current.delete(draftKey);
    }
  }, [openChat, tenantKey, unsentDraftScope]);

  useEffect(() => {
    for (const [key, rejection] of deferredDraftRejections.current) {
      if (rejection.scope !== unsentDraftScope) {
        deferredDraftRejections.current.delete(key);
      } else if (!queuePreparingKeysRef.current.has(key)) {
        deferredDraftRejections.current.delete(key);
        onSendRejected(...rejection.args);
      }
    }
  }, [onSendRejected, queuePreparationRevision, unsentDraftScope]);

  const onRetryDraftChange = useCallback((draftKey: string, submission: {
    text: string;
    attachments: readonly File[];
  }) => {
    if (retrySubmissionRef.current?.draftKey !== draftKey) return;
    const next = { draftKey, ...submission };
    retrySubmissionRef.current = next;
    setRetrySubmission(next);
    // Persist known restored files immediately and remove any stale image that
    // was replaced before the browser finishes reading the new File.
    keepDraft(draftKey, submission.text,
      submission.attachments.flatMap((file) => {
        const known = restoredAttachmentForFile(file);
        return known === undefined ? [] : [known];
      }));
    const revision = ++retryPersistRevision.current;
    if (submission.attachments.length === 0) return;
    void Promise.all(submission.attachments.map((file) => {
      let converted = retryFileConversions.current.get(file);
      if (converted === undefined) {
        const known = restoredAttachmentForFile(file);
        converted = known === undefined
          ? retryFileAttachment(file).catch((cause) => {
            retryFileConversions.current.delete(file);
            throw cause;
          })
          : Promise.resolve(known);
        retryFileConversions.current.set(file, converted);
      }
      return converted;
    })).then((attachments) => {
      if (retryPersistRevision.current !== revision || retrySubmissionRef.current?.draftKey !== draftKey) return;
      keepDraft(draftKey, submission.text, attachments);
    }).catch(() => undefined);
  }, []);

  /** Persists Eve's exact draft-to-session link before navigation can unmount it. */
  const onSessionIdentified = useCallback((draftKey: string, sessionId: string) => {
    const current = pendingDraftChatsRef.current;
    let changed = false;
    const next = current.map((draft) => {
      if (draft.draftKey !== draftKey || draft.sessionId === sessionId) return draft;
      changed = true;
      return { ...draft, sessionId };
    });
    if (!changed) return;
    pendingDraftChatsRef.current = next;
    keepPendingDraftChats(tenantKeyRef.current, next);
    setPendingDraftChats(next);
  }, []);

  /**
   * A reload can interrupt session assignment after Eve accepted the first
   * send. Match the persisted draft against the new index row, then remount on
   * that durable session with the pending prompt already moved onto its key.
   */
  useEffect(() => {
    const reconciled = reconcilePendingDraftChats(pendingDraftChats, chats, queuePreparingKeysRef.current);
    if (reconciled.matches.length === 0) return;
    const owner = draftOwnerRef.current;
    let cancelled = false;
    void (async () => {
      if (owner !== undefined) for (const { chat, draft } of reconciled.matches) {
        await moveComposerDraft(owner, draft.draftKey, chatIdOf(chat));
      }
      if (cancelled || draftOwnerRef.current !== owner || pendingDraftChatsRef.current !== pendingDraftChats) return;
      pendingDraftChatsRef.current = reconciled.remaining;
      setPendingDraftChats(reconciled.remaining);
      keepPendingDraftChats(tenantKey, reconciled.remaining);
      for (const { chat, draft } of reconciled.matches) {
        const sessionId = chatIdOf(chat);
        settleAcceptedDraft(draft.draftKey, draft.submittedText ?? draft.message.text, sessionId);
        const pending = movePendingChatMessage(draft.draftKey, sessionId);
        const replay = hydrationRef.current;
        const currentOpen = openRef.current;
        if (pending !== null && currentOpen?.sessionId === sessionId
          && replay?.session.sessionId === sessionId
          && !locallyRunningWorkspacesRef.current.has(currentOpen.key)
          && pendingTurnFollowStreamIndex(replay, pending) !== undefined) {
          // A settled cursor can load before the draft's session is discovered.
          // Read its receipt and reseed even if the ending cursor is unchanged.
          workspaceSeedCursorRef.current = "";
          replayDroppedTurn(currentOpen.key, sessionId, replay);
        }
        if (open === null || open.sessionId !== null || open.key !== draft.draftKey || startedSessionId === sessionId) continue;
        rememberOpenChat(sessionId);
        openChatIdRef.current = sessionId;
        workspaceSeedCursorRef.current = `${sessionId}:0`;
        setHistoricalTranscript(initialHistoricalTranscript(sessionId, tenantKey));
        setHydration({ events: [], session: { sessionId, streamIndex: 0 } });
        const nextOpen: OpenChat = {
          key: sessionId,
          sessionId,
          priorSessionIds: chat.priorSessionIds,
          status: chat.status,
          runSequence: chat.runSequence
        };
        continuationQueue.current.select(sessionId);
        openRef.current = nextOpen;
        setOpen(nextOpen);
        setStartedSessionId(null);
        setRolled(null);
      }
    })().catch(cause => { if (!cancelled) setSessionError(sessionErrorFrom(cause)); });
    return () => { cancelled = true; };
  }, [chats, deliveryRevision, open, pendingDraftChats, queuePreparationRevision, replayDroppedTurn, setHistoricalTranscript, startedSessionId, tenantKey]);

  useEffect(() => {
    if (pendingDraftChats.length === 0) return;
    void refreshPendingDrafts().catch(() => undefined);
    for (const delay of [250, 1_000, 2_500, 4_000, 8_000, 15_000, 30_000, DRAFT_REGISTRATION_GRACE_MS]) {
      scheduleChatRefresh(delay);
    }
    const interval = window.setInterval(() => {
      void refreshChats().catch(() => undefined);
      void refreshPendingDrafts().catch(() => undefined);
    }, DRAFT_RECONCILIATION_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [pendingDraftChats.length, refreshChats, refreshPendingDrafts, scheduleChatRefresh]);

  useEffect(() => () => {
    for (const timer of delayedChatRefreshes.current.values()) window.clearTimeout(timer);
    delayedChatRefreshes.current.clear();
  }, []);

  /**
   * What the open chat is doing, so the sidebar can say it. The refresh picks
   * up the durable status the runtime writes, which is the one that survives a
   * reload and is the only thing another tab's chat can be read from.
   */
  const reportedRunningChats = useRef(new Map<string, boolean>());
  const onRunningChange = useCallback(
    (workspaceKey: string, sessionId: string, running: boolean, startedHere = false, sequence?: number) => {
      if (running && startedHere) locallyRunningWorkspacesRef.current.set(workspaceKey, { sessionId, sequence });
      else if (!running && locallyRunningWorkspacesRef.current.get(workspaceKey)?.sessionId === sessionId) {
        locallyRunningWorkspacesRef.current.delete(workspaceKey);
      }
      setOptimisticRunningChats((current) => {
        const durable = chatsRef.current.find((chat) => chatIdOf(chat) === sessionId);
        if (running && !startedHere && !current.has(sessionId) && durable?.status === "running") return current;
        const previousSequence = durable?.runSequence ?? -1;
        return updateOptimisticRun(current, sessionId, running, previousSequence);
      });
      const wasRunning = reportedRunningChats.current.get(sessionId) === true;
      reportedRunningChats.current.set(sessionId, running);
      // Opening a chat that has already finished reports "not running" once.
      // Nothing settled, so the list has nothing new to show.
      if (!running && !wasRunning && chatsRef.current.find((chat) => chatIdOf(chat) === sessionId)?.status !== "running") return;
      void refreshChats().catch(() => undefined);
      if (running) {
        for (const delay of [1_000, 2_500, 4_000]) scheduleChatRefresh(delay);
      }
      if (!running) {
        // The runtime names a new chat off the turn's path just after the turn
        // settles, so the list is read again once that write has had a moment.
        for (const delay of [2_500, 8_000]) {
          scheduleChatRefresh(delay);
        }
      }
    },
    [refreshChats, scheduleChatRefresh]
  );
  const runningWorkspaceKey = open?.key;
  /** Whether Puffle is working on the chat on screen, for first-run tips that wait for a reply. */
  const [openChatWorking, setOpenChatWorking] = useState(false);
  /**
   * An agent made in its chat is in the list as soon as Puffle's reply that
   * made it settles, so the chat and Agents both know it exists without a
   * reload.
   */
  const creatingWorking = viewingAgentCreation && openChatWorking;
  const wasCreatingWorking = useRef(false);
  useEffect(() => {
    const settled = wasCreatingWorking.current && !creatingWorking;
    wasCreatingWorking.current = creatingWorking;
    if (!settled) return;
    let live = true;
    void listAgents().then((fresh) => {
      if (live) setAutomations(fresh);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [creatingWorking]);
  useEffect(() => setOpenChatWorking(false), [runningWorkspaceKey]);
  const onWorkspaceRunningChange = useCallback(
    (sessionId: string, running: boolean, startedHere = false, sequence?: number) => {
      if (runningWorkspaceKey !== undefined) {
        onRunningChange(runningWorkspaceKey, sessionId, running, startedHere, sequence);
        // A chat kept alive in the background reports too; only the open one counts.
        if (openRef.current?.key === runningWorkspaceKey) setOpenChatWorking(running);
      }
    },
    [onRunningChange, runningWorkspaceKey]
  );

  const onSessionStarted = useCallback(
    (draftKey: string, sessionId: string) => {
      const current = pendingDraftChatsRef.current;
      const next = current.map(draft => (draft.draftKey === draftKey || draft.sessionId === sessionId)
        && draft.message.agentInvocation === true
        ? { ...draft, message: { ...draft.message, settled: true as const } } : draft);
      if (next.some((draft, index) => draft !== current[index])) {
        pendingDraftChatsRef.current = next;
        keepPendingDraftChats(tenantKeyRef.current, next);
        setPendingDraftChats(next);
      }
      if (openRef.current?.key === draftKey) {
        rememberOpenChat(sessionId);
        setStartedSessionId(sessionId);
      }
      fileStartedChat(sessionId);
      triggerChatSetupRefresh();
    },
    [fileStartedChat, triggerChatSetupRefresh]
  );

  /** Keeps a chat-switch cache current with the live workspace transcript. */
  const onSessionProgress = useCallback((sessionId: string, next: ChatHydration, draftKey: string) => {
    // A live event is newer than any shell replay still loading for this
    // workspace. Invalidate that read before it can remount over the answer.
    if (openRef.current?.key === draftKey) {
      replayGeneration.current += 1;
      // The mounted hook already consumed these events. A later index refresh
      // at this cursor must not replace the composer while someone is typing.
      workspaceSeedCursorRef.current = `${sessionId}:${next.session.streamIndex}`;
      setHydration(current => mergeChatReplayHydration(current, next));
    }
    rememberReplay(replays.current, sessionId, next);
    const latest = next.events.at(-1);
    const turnId = terminalChatTurnId(next.events);
    if (
      turnId !== undefined
      || latest?.type === "session.waiting"
      // A turn eve holds on a person (0.69+) rests here, not at session.waiting.
      || latest?.type === "turn.waiting"
      || latest?.type === "session.completed"
      || latest?.type === "session.failed"
    ) {
      const streamIndex = next.session.streamIndex;
      const published = publishedTerminalStream.current;
      if (published?.sessionId === sessionId && published.turnId === turnId
        && (turnId !== undefined || published.streamIndex >= streamIndex)) return;
      publishedTerminalStream.current = { sessionId, streamIndex, turnId };
      publishChatTerminalActivity({
        sessionId,
        streamIndex,
        tenantKey: tenantKeyRef.current,
        ...(turnId === undefined ? {} : { turnId })
      });
      refreshBillingQuietly();
      triggerChatSetupRefresh();
    }
  }, [refreshBillingQuietly, setHydration, triggerChatSetupRefresh]);

  /**
   * The next message of a rolled-over chat started a fresh session, so the
   * chat's row is re-keyed to it: same sidebar entry, same title, project and
   * ratings, with the retired session kept behind it so a reload replays the
   * whole conversation. Not `onSessionStarted`: this send continues an
   * existing chat rather than starting one, so nothing new is filed.
  */
  const onSessionContinued = useCallback(
    (openKey: string, from: string, to: string) => {
      if (shellSessionMoves.current.delete(JSON.stringify([from, to]))) return;
      void continuationQueue.current.enqueue(openKey, from, to, continueChat, (linkFrom) => {
        if (openRef.current?.key !== openKey) return;
        // Keep the address on the durable chat until the server confirms the
        // old session is in the replacement's lineage. A reload before that
        // point would otherwise strand its images and transcript.
        cancelStoredTranscriptLoad();
        setHistoricalTranscript(initialHistoricalTranscript(to, tenantKey));
        rememberOpenChat(to);
        setStartedSessionId(to);
        // A chat that rolls over twice still maps from the session it was opened
        // on, which is the one the address and the sidebar still name.
        setRolled((current) => {
          const continued = current !== null && current.to === linkFrom;
          return {
            from: continued ? current.from : linkFrom,
            to,
            priorSessionIds: mergePriorSessionIds(
              to,
              continued ? current.priorSessionIds : undefined,
              [linkFrom]
            )
          };
        });
        replays.current.delete(linkFrom);
        void refreshChats().catch((cause: unknown) => {
          if (openRef.current?.key === openKey) {
            setError(messageFor(cause));
          }
        });
      })
        .catch((cause: unknown) => {
          if (openRef.current?.key === openKey) {
            setError(messageFor(cause));
          }
        });
    },
    [cancelStoredTranscriptLoad, refreshChats, setHistoricalTranscript, tenantKey]
  );

  /**
   * A mounted chat whose session can take no more messages rolls over in
   * place: remounted on the transcript it reported, with the session slot
   * empty, so the composer stays usable and the next message starts fresh.
   */
  const onChatDied = useCallback((sessionId: string, events: readonly MessageStreamEvent[]) => {
    const continued = rememberContinuationHydration(replays.current, sessionId, events);
    setHydration((current) =>
      current !== null && current.continuedFrom === sessionId ? current : continued
    );
    setGeneration((count) => count + 1);
  }, []);

  const openSessionId = open?.sessionId ?? null;
  const activeSessionId = activeChatSession(openSessionId, startedSessionId, rolled);
  /**
   * The New agent page is the agent chat before anything is sent. The first
   * message makes it an ordinary chat in place: its own header, its own
   * address, and its row in the chat list, with nothing redrawn.
   */
  const onNewAgentPage = viewingAgentCreation && activeSessionId === null;
  onNewAgentPageRef.current = onNewAgentPage;
  /** With no agents yet, Agents is the New agent page, beside a list that holds only the agent being made. */
  const agentsHome = onNewAgentPage && automations.length === 0;
  /**
   * An agent's chats, the one that creates it and its own conversation, are
   * chats underneath, but the Getting started tips are for ordinary chats:
   * none of them shows here, and being here settles none of them. Agents with
   * no agents yet is still Agents, so its own tip shows there.
   */
  const onAgentChat = (viewingAgentCreation || viewingAutomationConversation || agentConversationState !== undefined) && !agentsHome;
  const matchingHistoricalTranscript = historicalTranscriptState?.sessionId === activeSessionId
    && historicalTranscriptState.tenantKey === tenantKey
    ? historicalTranscriptState
    : null;
  const historicalMessages = matchingHistoricalTranscript?.messages ?? [];
  useEffect(() => {
    setEarlierReplayLoading(null);
    setEarlierReplayError(null);
    return () => {
      earlierReplayRead.current?.abort();
      earlierReplayRead.current = null;
    };
  }, [activeSessionId, tenantKey]);
  const loadEarlierHistory = useCallback(async (target?: EarlierHistoryTarget) => {
    const base = hydrationRef.current;
    const beforeIndex = hydration?.beforeIndex;
    if (activeSessionId === null || base?.session.sessionId !== activeSessionId
      || !hasEarlierLiveTurnPage(base, matchingHistoricalTranscript?.turns) || beforeIndex === undefined) {
      return loadChatLogTranscript("older", undefined, target?.messageKey);
    }
    if (base.beforeIndex !== beforeIndex) return false;
    if (earlierReplayRead.current !== null) return false;
    const controller = new AbortController();
    earlierReplayRead.current = controller;
    setEarlierReplayLoading(activeSessionId);
    setEarlierReplayError(null);
    try {
      const page = await readEarlierChatPage(base, getToken, { signal: controller.signal });
      const current = hydrationRef.current;
      if (controller.signal.aborted || tenantKeyRef.current !== tenantKey
        || openChatIdRef.current !== activeSessionId || current?.session.sessionId !== activeSessionId) return false;
      const next = rememberReplay(replays.current, activeSessionId, prependChatReplayPage(current, page));
      setHydration(next);
      return true;
    } catch {
      if (!controller.signal.aborted) setEarlierReplayError(activeSessionId);
      return false;
    } finally {
      if (earlierReplayRead.current === controller) {
        earlierReplayRead.current = null;
        setEarlierReplayLoading(null);
      }
    }
  }, [activeSessionId, tenantKey, getToken, loadChatLogTranscript, loadStoredTranscript, setHydration, hydration?.beforeIndex, matchingHistoricalTranscript?.turns]);
  const earlierReplayFailed = earlierReplayError !== null && earlierReplayError === activeSessionId;
  const hasEarlierHistory = hasEarlierLiveTurnPage(hydration, matchingHistoricalTranscript?.turns)
    || matchingHistoricalTranscript?.cursor !== null && matchingHistoricalTranscript?.cursor !== undefined;
  const historyLoading = activeSessionId === null ? undefined : transcriptLoadingPhase(
    matchingHistoricalTranscript, earlierReplayLoading === activeSessionId
  );
  const savedChatOpen = chatVisible && openSessionId !== null;
  const continuationMessages = matchingHistoricalTranscript?.continuationMessages ?? [];
  const historicalRuns = matchingHistoricalTranscript?.runs ?? [];
  const historicalSessionId = matchingHistoricalTranscript?.sessionId;
  const historicalTurns = matchingHistoricalTranscript?.turns;
  const historicalMessageTimestamps = useMemo(
    () => historicalSessionId === undefined || historicalTurns === undefined
      ? undefined
      : projectHistoricalTranscriptMessageTimestamps(historicalSessionId, historicalTurns),
    [historicalSessionId, historicalTurns]
  );
  const historyStatus = historicalTranscriptStatus(
    activeSessionId,
    matchingHistoricalTranscript?.phase,
    addressedSessionId,
    historicalMessages.length,
    matchingHistoricalTranscript?.incomplete
  );

  useEffect(() => {
    const measurement = chatOpenPerformance.current;
    if (!chatVisible) { measurement.cancel(); return; }
    if (activeSessionId === null) return;
    if (historyStatus === "failed" && historicalMessages.length === 0) {
      measurement.fail(activeSessionId);
      return;
    }
    const history = matchingHistoricalTranscript;
    // A prompt shell or loading row is not complete history. Cached rows can
    // be visible while a refresh is still loading; measure their first frame.
    if (!history || (history.messages.length === 0 && history.phase !== "beginning")) return;
    if (!chatMetricsRoot.current) return;
    return measurement.afterHistoryFrame(chatMetricsRoot.current, activeSessionId, {
      messages: history.messages.length, historyComplete: !history.incomplete
    });
  }, [activeSessionId, chatVisible, historyStatus, matchingHistoricalTranscript]);

  /**
   * An entry written before a reload belongs to the Next.js page that was
   * mounted then. Next would swap to that page while this shell repaints the
   * address, and the two disagree about what is on screen, so the entry loads
   * whole instead. Capture runs first and stops every other history listener.
   */
  useEffect(() => {
    const mountedRoute = nextRouteOfHistoryState(window.history.state);
    if (mountedRoute === null) return;
    const loadEarlierPage = (event: PopStateEvent) => {
      const entryRoute = nextRouteOfHistoryState(event.state);
      if (entryRoute === null || entryRoute === mountedRoute) return;
      event.stopImmediatePropagation();
      window.location.reload();
    };
    window.addEventListener("popstate", loadEarlierPage, { capture: true });
    return () => window.removeEventListener("popstate", loadEarlierPage, { capture: true });
  }, []);

  /** Browser history restores panes and chats without remounting the console shell. */
  useEffect(() => {
    const restoreAddress = () => {
      landing.current = null;
      const paneView = consoleViewForPath(window.location.pathname);
      if (paneView !== null) {
        viewRef.current = paneView;
        setView(paneView);
        if (paneView === "automations") {
          const autoId = automationIdForPath(window.location.pathname);
          setSelectedAutomationId(autoId ?? null);
          setAutomationTab(currentAutomationTab());
          setAgentSection(agentSectionForPath(window.location.pathname));
        }
        if (paneView === "billing") {
          const sub = subscriptionSubTabForPath(window.location.pathname);
          setSubscriptionSubTab(sub);
        }
        return;
      }
      const sessionId = chatSessionForPath(window.location.pathname);
      if (sessionId === undefined) return;
      viewRef.current = "chats";
      if (sessionId !== null && reusesOpenChat(sessionId, activeSessionId, rolled)) {
        setView("chats");
        return;
      }
      if (sessionId === null) {
        openChat(draftChat());
        return;
      }
      const chat = chats.find((item) => chatIdOf(item) === sessionId);
      openChat({ key: sessionId, sessionId, priorSessionIds: chat?.priorSessionIds, status: chat?.status, runSequence: chat?.runSequence });
    };
    window.addEventListener("popstate", restoreAddress);
    return () => window.removeEventListener("popstate", restoreAddress);
  }, [activeSessionId, chats, openChat, rolled]);

  /**
   * Keep the address on the open chat, so a reload or a shared link lands in
   * the same conversation. It replaces rather than pushes: the sidebar is the
   * way between chats, and a history entry per chat turns Back into a walk
   * through everything that was opened.
   */
  useEffect(() => {
    // Nothing is open yet on the first render, and the address is the one that
    // asked for a chat: rewriting it to "/" here would drop the link before
    // the load below has a chance to open what it named.
    if (open === null || view !== "chats") return;
    if (onNewAgentPage) {
      const address = pathForAutomation("new");
      if (`${window.location.pathname}${window.location.search}` !== address) window.history.replaceState(null, "", address);
      return;
    }
    const agentId = viewingAutomationConversation ? automationConversation?.agentId : undefined;
    const path = agentId !== undefined
      ? pathForAutomation(agentId)
      : activeSessionId === null ? "/" : `/chats/${encodeURIComponent(activeSessionId)}`;
    if (window.location.pathname === path) return;
    window.history.replaceState(null, "", path);
  }, [open, activeSessionId, view, onNewAgentPage, viewingAutomationConversation, automationConversation?.agentId]);

  /**
   * Keep the address in sync with the selected automation when on the automations view.
   */
  useEffect(() => {
    if (view !== "automations") return;
    const agentPage = selectedAutomationId !== null && agentSection !== null
      && selectedAutomationId !== "new" && selectedAutomationId !== AUTOMATION_DIRECTORY_PATH_ID;
    const path = agentPage ? pathForAgentSection(selectedAutomationId, agentSection) : pathForAutomation(selectedAutomationId);
    // An older link named the page as `?tab=`; the path says it now.
    const url = new URL(window.location.href);
    const legacyTab = url.searchParams.has("tab");
    if (window.location.pathname === path && !legacyTab) return;
    url.searchParams.delete("tab");
    window.history.replaceState(null, "", `${path}${url.search}`);
  }, [view, selectedAutomationId, agentSection]);

  /**
   * Keep the address in sync with the selected subscription sub-tab when on the billing/subscription view.
   */
  useEffect(() => {
    if (view !== "billing") return;
    const path = pathForSubscriptionSubTab(subscriptionSubTab);
    if (window.location.pathname === path) return;
    window.history.replaceState(null, "", path);
  }, [view, subscriptionSubTab]);

  const sidebarChats = useMemo(
    () => {
      const optimisticOrder = new Map(
        [...optimisticRunningChats.keys()].map((sessionId, index) => [sessionId, index])
      );
      return chats.map((chat) =>
        optimisticRunningChats.has(chatIdOf(chat)) && chat.status !== "running"
          ? { ...chat, status: "running" as const }
          : chat
      ).sort((left, right) =>
        (optimisticOrder.get(chatIdOf(right)) ?? -1) - (optimisticOrder.get(chatIdOf(left)) ?? -1)
      );
    },
    [chats, optimisticRunningChats]
  );
  /**
   * Agents' own conversations open from the Agents table, on each agent's
   * page, so the chat list leaves them out, under any id they were ever known
   * by.
   */
  const agentConversationIds = useMemo(
    () => new Set(automations.flatMap((agent) => agent.conversationId ? [agent.conversationId] : [])),
    [automations]
  );
  const listedChats = useMemo(
    () => agentConversationIds.size === 0
      ? sidebarChats
      : sidebarChats.filter((chat) => !agentConversationIds.has(chatIdOf(chat)) && !chat.priorSessionIds.some((id) => agentConversationIds.has(id))),
    [agentConversationIds, sidebarChats]
  );

  useChatSounds(listedChats, chatVisible ? visibleSessionId : null, tenantKey, chatListFresh);

  /**
   * A turn running anywhere else settles without this tab hearing anything, so
   * a chat left labelled working would stay that way until the next reload.
   */
  const refreshOpenChat = useCallback(async () => {
    const opened = openRef.current;
    const tenant = tenantKeyRef.current;
    if (opened?.sessionId === null || opened?.sessionId === undefined) return;
    const direct = await getChatBootstrap(opened.sessionId);
    const current = openRef.current;
    const indexed = direct.chat;
    if (tenantKeyRef.current !== tenant || current?.sessionId !== opened.sessionId || indexed === null
      || indexed.runSequence < (current.runSequence ?? -1)) return;
    const previous = directChats.current.get(indexed.id);
    chatAccess.current.set(indexed.id, direct);
    directChats.current.set(indexed.id, indexed);
    const advanced = indexed.runSequence > (current.runSequence ?? -1);
    const revised = previous?.runSequence === indexed.runSequence
      && previous.updatedAt !== indexed.updatedAt;
    if (!advanced && indexed.status === current.status && !revised) return;
    if (indexed.status !== "queued" && indexed.status !== "running" && indexed.status !== "waiting") {
      refreshTerminalTranscriptRef.current?.({ sessionId: opened.sessionId, tenantKey: tenant });
    }
    setOpen((held) => held?.sessionId !== opened.sessionId ? held : {
      ...held,
      status: indexed.status,
      runSequence: indexed.runSequence,
      ignoreReplayCursor: true
    });
  }, []);

  const openChatActive = savedChatOpen && (open?.status === "queued" || open?.status === "running" || open?.status === "waiting");
  const listedChatActive = optimisticRunningChats.size > 0 || chats.some((chat) => chat.status === "running" || chat.status === "waiting");
  useEffect(() => {
    if (!savedChatOpen && !listedChatActive) return;
    const refresh = async () => {
      if (document.visibilityState === "hidden") return;
      if (savedChatOpen) await refreshOpenChat();
      if (listedChatActive) await refreshChats();
    };
    // A settled chat hears a new turn from its session stream below; this slow check
    // only catches what the stream misses, such as agent results saved outside it.
    const every = openChatActive || listedChatActive ? 10_000 : 60_000;
    const timer = window.setInterval(() => void refresh().catch(() => undefined), every);
    return () => window.clearInterval(timer);
  }, [savedChatOpen, openChatActive, listedChatActive, refreshChats, refreshOpenChat]);

  // A settled open chat keeps its session stream open, so a turn a teammate,
  // another tab or an agent starts shows at once instead of on the next check.
  const settledSessionId = savedChatOpen && !openChatActive ? open?.sessionId ?? null : null;
  useEffect(() => {
    if (settledSessionId === null) return;
    let watching: AbortController | null = null;
    const watch = () => {
      if (watching !== null || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      watching = controller;
      void (async () => {
        while (await waitForSessionActivity(getToken, settledSessionId, controller.signal)) {
          await refreshOpenChat().catch(() => undefined);
        }
      })();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        watching?.abort();
        watching = null;
        return;
      }
      void refreshOpenChat().catch(() => undefined);
      watch();
    };
    watch();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      watching?.abort();
    };
  }, [settledSessionId, getToken, refreshOpenChat]);

  useEffect(() => {
    statusRepairMounted.current = true;
    return () => {
      statusRepairMounted.current = false;
    };
  }, []);

  const runStatusRecovery = useMemo<RunStatusRecovery>(() => new Map(), [getToken, tenantKey]);

  /**
   * The Eve stream is the truth about whether a turn settled. Reconcile every
   * sidebar row still marked working against a short durable tail, continuing
   * backwards in bounded pages when redelivery buried its completion. The server accepts
   * only terminal states and rejects an older sequence after a new turn starts.
   */
  useEffect(() => {
    if (statusRepairInFlight.current) return;
    const running = sidebarChats
      .filter((chat) => chat.status === "running" || chat.status === "waiting")
      .map((chat) => ({ id: chatIdOf(chat), runSequence: chat.runSequence, status: chat.status }));
    const runningIds = new Set(running.map((chat) => chat.id));
    for (const id of runStatusRecovery.keys()) {
      if (!runningIds.has(id)) runStatusRecovery.delete(id);
    }
    for (const id of statusRepairBackoff.current.keys()) {
      if (!runningIds.has(id)) statusRepairBackoff.current.delete(id);
    }
    for (const id of statusRepairWaiting.current.keys()) {
      if (!runningIds.has(id)) statusRepairWaiting.current.delete(id);
    }
    const now = Date.now();
    const due = running.filter((chat) => {
      // A row already confirmed waiting at this sequence needs no further
      // repair probe. The skip is status-scoped: a chat that moved on (back to
      // running inside the same turn, say) earns a fresh look.
      if (chat.status === "waiting"
        && statusRepairWaiting.current.get(chat.id) === chat.runSequence) return false;
      const delayed = statusRepairBackoff.current.get(chat.id);
      return delayed === undefined || delayed.sequence !== chat.runSequence || delayed.nextAt <= now;
    });
    if (due.length === 0) return;
    statusRepairInFlight.current = true;
    void repairChatStatuses(
      due,
      (chat) => readSettledRunStatus(chat.id, chat.runSequence, getToken, { recovery: runStatusRecovery }),
      (chat, settled) =>
        // Only a settle the server accepted earns the probe skip: recording it
        // before the PATCH lands would suppress the retry a rejected write needs.
        settleChatStatus(chat.id, settled.status, settled.sequence, chat.runSequence)
          .then((updated) => {
            if (updated && settled.status === "waiting") {
              statusRepairWaiting.current.set(chat.id, chat.runSequence);
            }
            return updated;
          })
    )
      .then((outcomes) => {
        if (!statusRepairMounted.current) return;
        let shouldRefresh = false;
        const recordedAt = Date.now();
        for (const outcome of outcomes) {
          if (outcome.state === "updated" || outcome.state === "unchanged") {
            statusRepairBackoff.current.delete(outcome.id);
            shouldRefresh = true;
            continue;
          }
          const previous = statusRepairBackoff.current.get(outcome.id);
          const failures = previous?.sequence === outcome.runSequence ? previous.failures + 1 : 1;
          const delay = statusRepairDelay(failures);
          statusRepairBackoff.current.set(outcome.id, {
            sequence: outcome.runSequence,
            failures,
            nextAt: recordedAt + delay
          });
        }
        if (shouldRefresh) {
          const terminalSequences = new Map(outcomes.flatMap((outcome) =>
            outcome.state === "updated" || outcome.state === "unchanged"
              ? [[outcome.id, outcome.runSequence] as const]
              : []
          ));
          void refreshChats()
            .then((list) => {
              const durableChats = new Map(list.map((chat) => [chatIdOf(chat), chat]));
              setOptimisticRunningChats((current) =>
                reconcileTerminalRepairs(current, durableChats, terminalSequences)
              );
            })
            .catch(() => undefined);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        statusRepairInFlight.current = false;
      });
  }, [runStatusRecovery, chats, getToken, refreshChats, sidebarChats]);

  /**
   * A workspace switched away mid-turn cannot observe settlement. Durable
   * status normally acknowledges the run before clearing it. A short turn can
   * settle between polls, so its newer terminal sequence can clear the hint
   * without requiring an intermediate running read.
   */
  useEffect(() => {
    const durableChats = new Map(chats.map((chat) => [chatIdOf(chat), chat]));
    setOptimisticRunningChats((current) => reconcileOptimisticRuns(current, durableChats));
  }, [chats]);

  useEffect(() => {
    const held = loadSeenChats(window.localStorage);
    seenNeedsSeed.current = held === null;
    setSeenChats(held ?? {});
  }, []);

  // The first visit has no record, and opening the console for the first time
  // must not turn its whole history into news: the first list seeds it as read.
  useEffect(() => {
    if (!seenNeedsSeed.current || seenChats === null || chats.length === 0) return;
    seenNeedsSeed.current = false;
    setSeenChats(seedSeenChats(chats));
  }, [chats, seenChats]);

  // The chat on screen is being read as it lands, so its record follows it.
  useEffect(() => {
    if (activeSessionId === null) return;
    const active = chats.find((chat) => chatIdOf(chat) === activeSessionId);
    if (active === undefined) return;
    setSeenChats((current) => (current === null ? current : markChatSeen(current, activeSessionId, active.updatedAt)));
  }, [chats, activeSessionId]);

  useEffect(() => {
    if (seenChats !== null) storeSeenChats(window.localStorage, seenChats);
  }, [seenChats]);

  const unreadIds = useMemo(
    () => (seenChats === null ? new Set<string>() : unreadChatIds(sidebarChats, seenChats, activeSessionId)),
    [sidebarChats, seenChats, activeSessionId]
  );

  // When the Automations pane was last on screen here, so its nav row can dot
  // itself when an automation changed since, the way the chat rows do.
  const [automationsSeen, setAutomationsSeen] = useState<string | null>(null);
  useEffect(() => {
    setAutomationsSeen(loadAutomationsSeen(window.localStorage));
  }, []);
  useEffect(() => {
    if (view !== "automations") return;
    const latest = latestAutomationChange(automations) ?? new Date().toISOString();
    setAutomationsSeen((held) => (held !== null && held >= latest ? held : latest));
  }, [view, automations]);
  useEffect(() => {
    if (automationsSeen !== null) storeAutomationsSeen(window.localStorage, automationsSeen);
  }, [automationsSeen]);
  const automationsDot = view !== "automations" && automationsUnseen(automations, automationsSeen);

  const activeChat = chats.find((chat) => chatIdOf(chat) === activeSessionId) ?? null;
  const directChat = activeSessionId === null ? null : directChats.current.get(activeSessionId) ?? null;
  const observedRunSequence = Math.max(open?.runSequence ?? -1, activeChat?.runSequence ?? -1,
    directChat?.runSequence ?? -1);
  const observedRunUpdate = [activeChat, directChat]
    .filter(chat => chat?.runSequence === observedRunSequence)
    .flatMap(chat => chat?.updatedAt === undefined ? [] : [chat.updatedAt])
    .sort().at(-1);
  const currentTurnRecovery = activeSessionId !== null
    && (observedRunSequence > 0 || (activeChat?.messageCount ?? directChat?.messageCount ?? 0) > 0
      || (hydration?.session.sessionId === activeSessionId && (hydration.session.streamIndex ?? 0) > 0)
      || matchingHistoricalTranscript?.turns.some(turn => turn.sourceSessionId === activeSessionId
        && (turn.sourceTurnSequence ?? turn.turnSequence) === observedRunSequence && turn.payload.agentReply !== true) === true)
    && (open?.status === "done" || open?.status === "failed")
    ? chatExecutionRecovery({ sessionId: activeSessionId, sequence: observedRunSequence,
      observedAt: observedRunUpdate, checkpoint: hydration, history: matchingHistoricalTranscript })
    : undefined;
  const currentTurnRecoveryPending = currentTurnRecovery?.status === "recovering";
  chatLogCurrentAuthority.current = currentTurnRecoveryPending && activeSessionId !== null
    ? { sessionId: activeSessionId, sequence: observedRunSequence, observedAt: observedRunUpdate }
    : null;
  // Recover only work absent from the execution checkpoint. Projection lag
  // after a witnessed completion remains a background history catch-up.
  const unprovenCurrentTurn = currentTurnRecoveryPending && activeSessionId !== null && chatVisible
    ? JSON.stringify([tenantKey, activeSessionId, observedRunSequence, observedRunUpdate ?? null])
    : null;
  // A send waits for the settled run's last turn to be shown, but only briefly.
  // Once the read that would show it has failed, or has taken this long, the
  // wait has no end the person can count on. Eve holds that turn either way,
  // so the message goes and saved history keeps catching up behind it.
  const currentTurnHoldsSends = currentTurnRecoveryPending && matchingHistoricalTranscript?.phase !== "retryable_failure"
    && (unprovenCurrentTurn === null || !overdueCurrentProofs.has(unprovenCurrentTurn));
  useEffect(() => {
    if (unprovenCurrentTurn === null) return;
    const timer = window.setTimeout(() => releaseCurrentProofHold(unprovenCurrentTurn), CURRENT_TURN_SEND_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [releaseCurrentProofHold, unprovenCurrentTurn]);
  useEffect(() => {
    // A read in flight repairs the same turn itself, and marks it as asked.
    if (unprovenCurrentTurn === null || requestedCurrentProof.current.has(unprovenCurrentTurn)
      || storedTranscriptLoad.current !== null) return;
    requestedCurrentProof.current.add(unprovenCurrentTurn);
    void loadChatLogTranscript("sync");
  }, [historicalTranscriptState, loadChatLogTranscript, unprovenCurrentTurn]);
  // Agent conversations can be absent from Recents. Their verified bootstrap
  // still describes current work. Sequences only compare within that session.
  const activeOpen = open?.sessionId === activeSessionId ? open : null;
  const activeRuntime = activeChat !== null && activeChat.runSequence >= (activeOpen?.runSequence ?? -1)
    ? activeChat
    : activeOpen;
  const activeAccess = activeSessionId === null ? undefined : chatAccess.current.get(activeSessionId);
  const activeRunning = activeSessionId !== null && (
    optimisticRunningChats.has(activeSessionId)
    || activeRuntime?.status === "running"
    || activeRuntime?.status === "queued"
    || activeRuntime?.status === "waiting"
  );
  const activeAgentAvatarId = viewingAutomationConversation && activeSessionId !== null && (
    optimisticRunningChats.has(activeSessionId)
    || activeRuntime?.status === "running"
    || activeRuntime?.status === "queued"
    || (agentRunPendingSession === activeSessionId && activeRuntime?.status !== "waiting")
  ) ? automationConversation?.agentId ?? null : null;
  // Marks and mentions share live run states even outside the agent's own page.
  useEffect(() => {
    if (view !== "automations" && view !== "connections" && !viewingAutomationConversation && !viewingAgentCreation && automations.length === 0) return;
    let live = true;
    const refresh = async () => {
      const fresh = claimPaneRead("automations");
      const loaded = await listAgents();
      if (live && fresh()) {
        setAutomations(loaded);
        // This read can supersede an opening read, which then skips its own update.
        setAutomationsLoaded(true);
      }
    };
    const stop = watchAgentHealth(refresh, viewingAutomationConversation && activeSessionId !== null
      && (activeRunning || openChatWorking || agentRunPendingSession === activeSessionId
        || pageAgent?.avatarState === "running" || pageAgent?.avatarState === "permission"));
    return () => { live = false; stop(); };
  }, [view, tenantKey, claimPaneRead, viewingAutomationConversation, viewingAgentCreation, automations.length, activeRunning, openChatWorking, agentRunPendingSession, activeSessionId, pageAgent?.avatarState]);
  const logFollowsRun = chatVisible && activeSessionId !== null
    && (activeRunning || agentRunPendingSession === activeSessionId);
  /** Agent replies and mentions land in the log outside Eve's stream, so a pending run is followed there. */
  useEffect(() => {
    if (!logFollowsRun) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadChatLogTranscript("sync");
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [loadChatLogTranscript, logFollowsRun]);
  const accessPending = activeOpen !== null && activeOpen.sessionId !== null
    && activeOpen.status === undefined && activeOpen.ignoreReplayCursor !== true;
  // An agent's conversation runs as its creator, so the agent in hand says who may write in it
  // before the server answers; the server's own answer still wins once it lands.
  const agentCreatorId = viewingAutomationConversation ? pageAgent?.creatorId : undefined;
  const canContinue = activeChat?.canContinue ?? activeAccess?.canContinue
    ?? (agentCreatorId === undefined || !userId ? undefined : agentCreatorId === userId || agentCreatorId === `clerk:${userId}`);
  const ownedQueueDraftKey = (activeChat?.canContinue ?? activeAccess?.canContinue) === true
    ? activeChat?.draftKey ?? directChat?.draftKey
    : undefined;
  const priorContextSources = activeSessionId === null ? [] : mergePriorSessionIds(
    activeSessionId,
    activeChat?.priorSessionIds,
    open?.priorSessionIds,
    rolled?.to === activeSessionId ? rolled.priorSessionIds : undefined
  );
  const storedContextRequired = activeSessionId !== null && priorContextSources.length > 0;
  const continuationContextRequired = (activeChat?.canContinue ?? activeAccess?.canContinue) !== false
    && (storedContextRequired || hydration?.continuedFrom !== undefined);
  const contextScope = hydration?.continuedFrom !== undefined ? "replacement" : "prior";
  const canonicalContextReady = historicalContextReady(matchingHistoricalTranscript, contextScope);
  const contextSources = contextScope === "replacement" && activeSessionId !== null
    ? [...priorContextSources, activeSessionId] : priorContextSources;
  const contextKey = JSON.stringify([tenantKey, userId, activeSessionId, chatNavigationGeneration.current, contextScope, contextSources]);
  const matchingSourceContext = sourceContext?.key === contextKey ? sourceContext.context : undefined;
  /** The context key whose fresh context read failed, which lets the log page back for context. */
  const [sourceContextFailure, setSourceContextFailure] = useState<string | null>(null);
  const storedContextReady = canonicalContextReady || matchingSourceContext !== undefined;
  useLayoutEffect(() => {
    if (!chatVisible) setSourceContext(null);
  }, [chatVisible]);
  useEffect(() => {
    // Prepare the bounded model context alongside display history. Otherwise
    // reaching retired sessions can first page through megabytes of live tools.
    if (activeSessionId === null || !chatVisible || !continuationContextRequired || storedContextReady
      || accessPending) return;
    const controller = new AbortController();
    void loadRecentTranscriptContext({ sessionId: activeSessionId, sourceSessionIds: contextSources,
      getToken, signal: controller.signal }).then(messages => {
      if (!controller.signal.aborted) setSourceContext({ key: contextKey, context: continuationContext(messages) ?? null });
    }).catch(cause => {
      if (controller.signal.aborted) return;
      console.warn("Could not prepare recent conversation context", {
        exceptionType: cause instanceof Error ? cause.name : typeof cause
      });
      setSourceContextFailure(contextKey);
    });
    return () => controller.abort();
    // contextKey covers the member, tenant, navigation, chat, scope and source order.
  }, [chatVisible, continuationContextRequired, storedContextReady, accessPending, contextKey, getToken]);
  useEffect(() => {
    if (!chatVisible || !continuationContextRequired
      || storedContextReady
      || matchingHistoricalTranscript?.phase === "retryable_failure"
      || matchingHistoricalTranscript?.phase === "cancelled") return;
    void loadStoredTranscript(contextScope);
  }, [chatVisible, continuationContextRequired, contextScope, storedContextReady, matchingHistoricalTranscript?.phase, loadStoredTranscript]);
  useEffect(() => {
    // The log reads older entries for context only after the fresh context
    // read failed, never on a normal open.
    if (!chatVisible || !continuationContextRequired || storedContextReady
      || sourceContextFailure !== contextKey
      || matchingHistoricalTranscript?.phase === "retryable_failure"
      || matchingHistoricalTranscript?.phase === "cancelled") return;
    void loadChatLogTranscript("context", contextScope);
  }, [chatVisible, continuationContextRequired, contextKey, contextScope, storedContextReady, sourceContextFailure,
    matchingHistoricalTranscript?.phase, loadChatLogTranscript]);
  const continuationHistoryStatus = continuationContextRequired && !storedContextReady
    ? historyStatus === "failed" ? "failed" : "loading"
    : historyStatus;
  /**
   * Titles of the chats this tab has seen listed. The list is now the answer to
   * a search, so the chat being read can be filtered out of it, and the chat you
   * are reading does not lose its name because you looked for another one.
   */
  const titles = useRef(new Map<string, string>());
  useEffect(() => {
    if (activeSessionId === null || activeChat?.title == null) return;
    titles.current.set(activeSessionId, activeChat.title);
  }, [activeSessionId, activeChat?.title]);
  const remembered = activeSessionId === null ? undefined : titles.current.get(activeSessionId);
  const storedChatOrigin = activeChat?.origin
    ?? directChat?.origin
    ?? (activeSessionId === null ? { channel: "web", label: null } : chatOrigins.current.get(activeSessionId))
    ?? { channel: "web", label: null };
  // Older channel chats predate `origin.author`. The sidebar has already
  // resolved their verified owner, so keep those historic transcripts legible
  // while new channel turns carry the sender directly from the runtime.
  const chatOrigin = storedChatOrigin.author === undefined
    && storedChatOrigin.channel !== "web"
    && activeChat?.ownerName !== undefined
    && activeChat.ownerName !== "Former member"
    ? { ...storedChatOrigin, author: activeChat.ownerName }
    : storedChatOrigin;
  const chatTitle = activeChat?.title
    ?? directChat?.title
    ?? remembered
    ?? (activeSessionId === null ? "New chat" : chatOrigin.channel === "web"
      ? "Puffle"
      : chatOrigin.label === null ? `${chatOrigin.channel} conversation` : `Conversation in ${chatOrigin.label}`);
  const paneTitle = view === "chats" ? null : isSettingsView(view) ? "Settings" : PANE_TITLES[view];
  const channelGroups = useMemo(() => splitIntegrationChannels(channels), [channels]);
  const section =
    view === "chats" ? null : view === "instructions" ? (
      <InstructionsPane
        instructions={instructions}
        onSaved={(next) => {
          setInstructions(next);
          triggerSetupRefresh();
          announceTourProgress("workspace-instructions");
        }}
      />
    ) : view === "automations" ? (
      <AutomationsPane
        modelInfo={model}
        members={organization?.members}
        automations={automations}
        // An empty list is only ever on its way to the New agent page, so it
        // waits in the list's loading shape rather than saying "No agents yet".
        // A linked agent the caller cannot see says so instead of waiting.
        loading={!automationsLoaded || (automations.length === 0 && automationsListError === null && selectedAutomationId === null)}
        onChanged={commitAutomations}
        onChangeAgentAvatar={onChangeAgentAvatar}
        onStartChat={startChatWithPrompt}
        onCreateAgent={(request) => openAgentCreation({ request })}
        topbarSlot={agentsTopbarSlot}
        onOpenChat={openAgentRun}
        conversation={agentConversationState}
        onRetryConversation={() => setAgentLookupRetry((retry) => retry + 1)}
        onOpenSettings={openAgentSection}
        onOpenAgent={(agentId) => leaveAgentSettings(() => openAgentPage(agentId))}
        detail={agentSection !== null}
        tab={automationTab}
        onTabChange={(tab) => {
          setAutomationTab(tab);
          setAgentSection(tab);
        }}
        initialSelectedId={initialAutomationId ?? null}
        initialRunsPage={initialRunsRead.current?.tenant === tenantKey && initialRunsRead.current.id === selectedAutomationId
          ? initialRunsRead.current.page
          : undefined}
        selectedId={selectedAutomationId}
        onSelectedChange={(id) => {
          setSelectedAutomationId(id);
          setAgentSection(null);
        }}
        onConnectService={(service) =>
          openSetupDestination("connections", service === "slack" ? "slack" : "gmail-composio")
        }
        // A directory automation names the plugins it needs by their own slug.
        onOpenPlugin={(slug) => openSetupDestination("connections", slug)}
        listInColumn
        onDirtyChange={onAgentSettingsDirty}
        discardEdits={agentEditsDiscarded}
      />
    ) : view === "setup" ? (
      <SetupPane
        claimingStepId={claimingSetupStepId}
        loading={!setupLoaded}
        setup={setup}
        onClaim={claimSetupReward}
        onOpenDestination={openSetupDestination}
        onRestartTour={restartTour}
        onRetry={() => {
          setPaneError(null);
          void refreshSetup().catch((cause) => setPaneError(messageFor(cause)));
        }}
      />
    ) : view === "memory" ? (
      // Memory reads itself: the packages a member may see are decided by the
      // server per request, so the shell has nothing to cache for it.
      <MemoryPane />
    ) : view === "drives" ? (
      // Drives read themselves too, and for the same reason: what the reader can
      // reach is decided per member by the server, so the shell has nothing to
      // hand this pane that would still be true for somebody else.
      <DrivesPane onChanged={triggerSetupRefresh} />
    ) : view === "skills" ? (
      <SkillsPane
        canManage={skillsPermissions.canManage}
        limits={skillLimits}
        readOnlyReason={skillsPermissions.readOnlyReason}
        onStartChat={startChatWithPrompt}
        onChanged={(next) => {
          if (next.length > skills.length) announceTourProgress("workspace-skill");
          setSkills(next);
          triggerSetupRefresh();
        }}
        skills={skills}
      />
    ) : view === "billing" ? (
      <SubscriptionPane
        billing={billing}
        outcome={billingOutcome}
        subTab={subscriptionSubTab}
      />
    ) : view === "models" ? (
      <ModelsPane
        account={modelAccount}
        loading={!modelAccountLoaded && paneError === null}
        onAccountChanged={commitModelAccount}
        onRefresh={refreshModelAccount}
        openAccount={connectionSetupIntent === "model-account"}
        openClaude={connectionSetupIntent === "claude-account"}
        onClaudeAccountChanged={() => { void refreshModelChoice().catch(() => undefined); }}
        onProviderKeyChanged={() => { void refreshModelChoice().catch(() => undefined); }}
        onOpenAccountHandled={clearConnectionSetupIntent}
        openKey={connectionSetupIntent !== null && connectionSetupIntent.startsWith("model-key:") ? connectionSetupIntent : null}
        onChooseModel={onChooseModel}
      />
    ) : view === "environment" ? (
      // Reads itself, like Memory: which personal variables a member sees is
      // decided by the server per request.
      <EnvironmentPane organization={organization} />
    ) : view === "mcp" ? (
      <McpPane />
    ) : view === "experimental" ? (
      <ExperimentalPane />
    ) : view === "account" ? (
      <AccountPane />
    ) : view === "organization" ? (
      <OrganizationPane organization={organization} onChanged={setOrganization} />
    ) : view === "members" ? (
      <MembersPane
        organization={organization}
        onChanged={(next) => {
          setOrganization(next);
          triggerSetupRefresh();
        }}
      />
    ) : (
      <ConnectionsPane
        organization={organization}
        external={external}
        github={githubConnection}
        slack={channelGroups.slack}
        notice={installOutcome}
        canManage={canManageRules}
        loading={!connectionsLoaded && (external.status !== "ready" || inventoryStale)}
        onExternalChanged={commitExternal}
        onGitHubChanged={commitGitHubConnection}
        onSlackChanged={commitSlack}
        onStartChat={startChatWithPrompt}
        setupIntent={connectionSetupIntent}
        onSetupIntentHandled={clearConnectionSetupIntent}
        attention={pluginsNeedingAttention}
      />
    );
  const paneBody = isSettingsView(view) ? (
    <SettingsPane
      onSelectSubscriptionSubTab={selectSubscriptionSubTab}
      section={view}
      subscriptionSubTab={subscriptionSubTab}
    >
      {section}
    </SettingsPane>
  ) : (
    section
  );

  /**
   * A pane's read can fail with a chat already open over it, and that failure
   * has nowhere else to go: the workspace is mounted, so the console's own
   * error card is not on screen, and the pane would otherwise sit on the empty
   * defaults as though that were the answer.
   */
  const pane = paneBody === null ? null : (
    <div className={`pane-with-error ${view === "automations" ? "!max-w-none !w-full !flex-1" : ""}`}>
      {paneError !== null && view !== "setup" && (
        <p className="composer-error pane-error">{paneError}</p>
      )}
      {view === "automations" && automationsListError !== null && (
        <div className="pane-error flex items-center gap-3">
          <p className="composer-error">{automationsListError}</p>
          <button className="button" type="button" onClick={() => {
            setAutomationsLoaded(false);
            setAutomationsListError(null);
            setAutomationsRetry((retry) => retry + 1);
          }}>Try again</button>
        </div>
      )}
      {error !== null && <p className="composer-error pane-error">{error}</p>}
      {view === "automations" && automationsListError !== null && automations.length === 0 ? null : paneBody}
    </div>
  );
  const planNotice = freePlanNotice({
    canContinue: (activeChat?.canContinue ?? activeAccess?.canContinue) !== false,
    billing
  });
  const visiblePlanNotice = planNotice !== null && !freePlanNoticeIsDismissed(noticeDismissalScope, planNotice.kind)
    ? planNotice
    : undefined;

  /** The open chat is an agent's own conversation, headed by that agent. */
  const agentChatPage = !onNewAgentPage && (viewingAutomationConversation || agentConversationState !== undefined) && pageAgent !== undefined;
  const workspaceNode: ReactElement<{ hidden?: boolean; "aria-hidden"?: boolean; style?: CSSProperties }> | null = open !== null && hydration !== null ? (
    <div key={open.key} style={{ display: "contents" }}>
      <ChatDraftUploadsProvider key={`${tenantKey}:${userId}:${open.key}`} draftKey={open.key} tenantKey={tenantKey}>
      <ConsoleErrorBoundary key={`${open.key}:${generation}`} chatId={openSessionId ?? undefined}>
        <Workspace
          draftHandoff={draftHandoff}
          chatTitle={chatTitle}
          appearance={agentChatPage ? "agent" : "chat"}
          topbarHeading={onNewAgentPage
            ? <NewAgentTopbarHeading onBack={leaveAgentPage} />
            : agentChatPage
              ? (
                <AgentPageHeading
                  agent={pageAgent}
                  backOnPhoneOnly
                  members={organization?.members}
                  onBack={leaveAgentPage}
                  onChangeAvatar={agentEditableBy(pageAgent, organization?.members.find((member) => member.you))
                    ? (change) => onChangeAgentAvatar(pageAgent.agentId, change) : undefined}
                  page="chat"
                />
              )
              : onAgentsInnerPage ? <AgentsTopbarHeading slotRef={setAgentsTopbarSlot} /> : undefined}
          topbarRule={!(view === "automations" && selectedAutomationId === AUTOMATION_DIRECTORY_PATH_ID)}
          onOpenAgentPage={!onNewAgentPage && (viewingAutomationConversation || agentConversationState !== undefined) && pageAgent !== undefined
            ? (tab) => openAgentSection(tab, pageAgent.agentId)
            : undefined}
          opening={onNewAgentPage ? newAgentOpening(openAgentsDirectory) : undefined}
          agentNotices={viewingAutomationConversation && pageAgent !== undefined ? (
            <AgentConversationNotices
              agent={pageAgent}
              dismissalScope={noticeDismissalScope}
              onChanged={(saved) => commitAutomations((current) => current.map((item) => item.agentId === saved.agentId ? saved : item))}
              onOpenPlugin={(slug) => openSetupDestination("connections", slug)}
              onReviewRuns={() => openAgentSection("runs")}
            />
          ) : undefined}
          composerContext={onNewAgentPage
            ? newAgentComposerContext
            : viewingAutomationConversation && pageAgent !== undefined ? agentComposerContext(pageAgent, () => openAgentSection("settings")) : undefined}
          agentConversation={viewingAutomationConversation}
          automationRunAt={viewingAutomationConversation ? automationConversation?.runAt : undefined}
          browserTaskAgent={viewingAutomationConversation ? pageAgent : undefined}
          onBrowserTaskHealthChange={fresh => {
            paneReads.current.automations += 1;
            setAutomations(items => items.map(item => item.agentId === fresh.agentId && item.updatedAt === fresh.updatedAt
              ? { ...item, health: fresh.health } : item));
          }}
          onBrowserTaskHelp={viewingAutomationConversation && pageAgent ? () => startChatWithPrompt(
            `Help me continue ${pageAgent.name} (agent ${pageAgent.agentId}). Check its blocked run and existing signed-in browser profile. Help me complete any private sign-in only if needed, then use browser recovery to continue the task. Verify uncertain actions before repeating anything.`
          ) : undefined}
          chatOrigin={chatOrigin}
          onChatIndexChanged={refreshChatIndex}
          draftKey={open.key}
          queueDraftKey={ownedQueueDraftKey}
          onQueuePreparingChange={(preparing) => onQueuePreparingChange(open.key, preparing)}
          tenantKey={tenantKey}
          hydration={hydration}
          computerSessionId={activeSessionId ?? undefined}
          initialReplayPending={initialReplayPending || currentTurnHoldsSends}
          recoveryReason={currentTurnHoldsSends ? "unseen-turn" : "opening"}
          revalidatingCachedTurn={revalidatingCachedTurn}
          executionGeneration={executionGeneration}
          accessPending={accessPending && canContinue === undefined}
          executionError={hydrationError ?? undefined}
          failedReplays={failedReplays}
          readAuthError={readAuthFailure?.scope === JSON.stringify([tenantKey, activeSessionId]) ? readAuthFailure.message : undefined}
          onReadAuthError={stopReadForAuth}
          onRetryExecution={() => {
            retryReadAuth();
            setAttempt(count => count + 1);
            void loadChatLogTranscript("retry");
          }}
          sendContextHydration={openSessionId === null || revalidatingCachedTurn ? hydration : replays.current.get(openSessionId) ?? hydration}
          historicalMessages={historicalMessages}
          hasEarlierHistory={initialReplayPending || earlierReplayFailed || matchingHistoricalTranscript?.incomplete === true
            || ((hydration.beforeIndex ?? 0) > 0 && matchingHistoricalTranscript?.phase !== "beginning")
            || matchingHistoricalTranscript?.cursor != null}
          historicalLaterEndings={matchingHistoricalTranscript?.laterEndings}
          historicalRuns={historicalRuns}
          historicalMessageTimestamps={historicalMessageTimestamps}
          continuationMessages={continuationMessages}
          preparedContextMessages={canonicalContextReady
            ? matchingHistoricalTranscript?.preparedContext?.scope === contextScope
              ? matchingHistoricalTranscript.preparedContext.messages : undefined
            : undefined}
          preparedSourceContext={canonicalContextReady ? undefined : matchingSourceContext}
          storedContextReady={storedContextReady}
          storedContextRequired={storedContextRequired}
          historyStatus={earlierReplayFailed ? "failed" : continuationHistoryStatus}
          onLoadEarlierHistory={hasEarlierHistory ? loadEarlierHistory : undefined}
          historyLoading={historyLoading}
          onAgentRunPendingChange={onAgentRunPendingChange}
          model={model}
          onChatUpdate={(sessionId, title, preview, content) => onChatUpdate(open.key, sessionId, title, preview, content)}
          onChooseModel={onChooseModel}
          onChooseReasoningEffort={onChooseReasoningEffort}
          onConnectPersonal={connectPersonal}
          onRefreshModel={refreshModelChoice}
          onConnectByok={connectByok}
          onOpenModelSettings={openModelSettings}
          onRetryHistory={earlierReplayFailed ? () => { void loadEarlierHistory(); } : historyStatus === "failed" ? () => { void loadChatLogTranscript("retry"); } : undefined}
          onRunningChange={onWorkspaceRunningChange}
          onDeliveryPendingChange={(pending) => onDeliveryPendingChange(open.key, pending)}
          onBillingRefresh={refreshBillingQuietly}
          runningHint={activeRunning}
          runningSequenceHint={activeRuntime?.runSequence}
          serverWaiting={activeRuntime?.status === "waiting"
            && !(activeSessionId !== null && optimisticRunningChats.has(activeSessionId))}
          serverStatus={activeRuntime?.status}
          onReplayRequested={replayDroppedTurn}
          onSessionProgress={onSessionProgress}
          onSessionStarted={(sessionId) => onSessionStarted(open.key, sessionId)}
          onSessionIdentified={onSessionIdentified}
          onSendRejected={onSendRejected}
          retrySubmission={retrySubmission?.draftKey === open.key ? retrySubmission : null}
          onRetryDraftChange={onRetryDraftChange}
          onSendStarted={onSendStarted}
          onSessionContinued={(from, to) => onSessionContinued(open.key, from, to)}
          onChatDied={onChatDied}
          onSettleModel={settleModel}
          onRenameChat={accessPending || activeSessionId === null || (activeChat?.canManage ?? activeAccess?.canManage) === false ? undefined : (title) => onRenameChat(activeSessionId, title)}
          onDeleteChat={accessPending || activeSessionId === null || (activeChat?.canManage ?? activeAccess?.canManage) === false ? undefined : () => onDeleteChat(activeSessionId)}
          shareMembers={accessPending || activeSessionId === null || canContinue !== true ? undefined : organization?.members ?? []}
          onNewChat={() => startNewChat()}
          onOpenView={selectView}
          onOpenPlugin={(pluginId) => openSetupDestination("connections", pluginId)}
          notice={visiblePlanNotice}
          onDismissNotice={onDismissNotice}
          readOnly={canContinue === false}
          hideScreenButtons={onNewAgentPage}
          onToggleSidebar={() => setSidebarHidden((hidden) => !hidden)}
          pane={pane}
          paneTitle={paneTitle}
          sidebarHidden={sidebarHidden}
          skills={skills}
        />
      </ConsoleErrorBoundary>
      </ChatDraftUploadsProvider>
    </div>
  ) : null;
  activeWorkspaceNodeRef.current = open === null || workspaceNode === null
    ? null
    : { key: open.key, node: workspaceNode };

  const startNewChat = () => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
    openChat(savedUnsentDraft(unsentDraftScope) ?? draftChat());
  };
  useKeyboardShortcut("newChat", startNewChat);
  const selectChat = (chatId: string, listed?: ChatSummary) => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
    if (reusesOpenChat(chatId, activeSessionId, rolled) && open?.status !== undefined) {
      if (!chatVisible) {
        const cache = historicalTranscripts.current.get(JSON.stringify([tenantKey, chatId]));
        chatOpenPerformance.current.begin(chatId, (cache?.messages.length ?? 0) > 0, "sidebar");
      }
      selectView("chats");
      return;
    }
    const chat = listed ?? sidebarChats.find((c) => chatIdOf(c) === chatId) ?? chats.find((c) => chatIdOf(c) === chatId);
    openChat({
      key: chatId,
      sessionId: chatId,
      priorSessionIds: chat?.priorSessionIds,
      status: chat?.status,
      runSequence: chat?.runSequence
    }, "chats", "sidebar");
  };
  const [chatSearchOpen, setChatSearchOpen] = useState(false);
  const { theme, preference: themePreference, setPreference: setThemePreference } = useTheme();
  const goToView = (next: ConsoleView, subTab?: SubscriptionSubTab) => {
    if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
    if (next === "automations") {
      openAgents();
      return;
    }
    selectView(next, subTab);
  };
  const chatSearchCommands = consoleCommands({
    theme,
    themePreference,
    sidebarHidden,
    onNewChat: startNewChat,
    onGoTo: goToView,
    onToggleSidebar: () => setSidebarHidden((hidden) => !hidden),
    onSetTheme: setThemePreference,
    onOpenDocs: () => window.open(DOCS_URL, "_blank", "noopener,noreferrer")
  });
  useKeyboardShortcut("searchChats", () => setChatSearchOpen(true));

  /**
   * Agents keeps every agent listed beside the open one, beside a new one being
   * made and beside the directory, once the workspace has any.
   */
  const viewingDirectory = view === "automations" && selectedAutomationId === AUTOMATION_DIRECTORY_PATH_ID;
  const agentsColumnShown = viewingAgentCreation
    || viewingAutomationConversation
    || (viewingDirectory && automations.length > 0)
    || (view === "automations" && selectedAutomationId !== "new" && !viewingDirectory);
  const columnAgentId = pageAgentId ?? (view === "automations" ? selectedAutomationId : null);
  // Opening or closing the agents column snaps the layout and slides the pieces on the compositor,
  // so the motion keeps going while the page under it renders. The motion is set during this render,
  // so it lands in the same commit as the new layout instead of costing a second render first.
  const [agentsMotionState, setAgentsMotionState] = useState<{ shown: boolean; motion: "opening" | "closing" | null }>(
    { shown: agentsColumnShown, motion: null },
  );
  if (agentsMotionState.shown !== agentsColumnShown) {
    setAgentsMotionState({ shown: agentsColumnShown, motion: agentsColumnShown ? "opening" : "closing" });
  }
  const agentsMotion = agentsMotionState.motion;
  useEffect(() => {
    if (agentsMotionState.motion === null) return;
    // A little past --agents-motion-duration, so the slide always finishes first.
    const settled = window.setTimeout(() => setAgentsMotionState((state) => ({ ...state, motion: null })), 460);
    return () => window.clearTimeout(settled);
  }, [agentsMotionState]);
  // A piece that mounts mid-motion, such as the conversation replacing its skeleton,
  // joins the slide where it has got to instead of starting it again.
  useLayoutEffect(() => {
    if (agentsMotion === null || typeof CSSAnimation === "undefined" || typeof document.getAnimations !== "function") return;
    const slides = document.getAnimations().filter((animation): animation is CSSAnimation =>
      animation instanceof CSSAnimation && AGENTS_MOTION_ANIMATIONS.has(animation.animationName));
    const started = slides.flatMap((slide) => typeof slide.startTime === "number" ? [slide.startTime] : []);
    if (started.length === 0) return;
    const start = Math.min(...started);
    for (const slide of slides) if (slide.startTime === null) slide.startTime = start;
  });
  // A creator missing from the member list means the list predates them, so it is read again once.
  const missingCreator = organization !== null
    && automations.some((agent) => agent.creatorId !== undefined && agentCreator(organization.members, agent.creatorId) === undefined);
  const membersRechecked = useRef(false);
  useEffect(() => {
    if (!agentsColumnShown || !missingCreator || membersRechecked.current) return;
    membersRechecked.current = true;
    void getOrganization({ fresh: true })
      .then(setOrganization)
      .catch(() => undefined);
  }, [agentsColumnShown, missingCreator]);
  /** On a phone the list is the page until an agent, a new one or the directory is open. */
  const agentsListOnly = agentsColumnShown && columnAgentId === null && !viewingAgentCreation && !viewingDirectory;

  return (
    <AgentAvatarsProvider agents={automations} activeAgentId={activeAgentAvatarId}>
    <div
      ref={chatMetricsRoot}
      className={`app${sidebarHidden ? " sidebar-hidden" : ""}${agentsColumnShown ? " with-agents-column" : ""}${agentsListOnly ? " agents-list-only" : ""}${agentsMotion === null ? "" : ` agents-${agentsMotion}`}`}
    >
      <SessionReplay />
      <ProductTour
        chatOpen={activeSessionId !== null}
        chatWorking={openChatWorking}
        onCelebratesChange={onTourCelebratesChange}
        onNavigate={openTourDestination}
        onUnseenChange={setTourUnseenViews}
        paused={onAgentChat}
        restartRequest={tourRestartRequest}
        setup={setup}
        view={agentsHome ? "automations" : view}
      />
      {isSettingsView(view) && (
        <SettingsSidebar
          onBack={() => {
            if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
            const placeholder = landingPlaceholderRef.current;
            landingPlaceholderRef.current = null;
            const remembered = rememberedOpenChat();
            if (returnViewRef.current === "chats" && placeholder !== null && open?.key === placeholder
              && remembered !== null && remembered !== NEW_CHAT_OPEN) {
              const listed = chats.find((chat) => chatIdOf(chat) === remembered);
              openChat({
                key: remembered,
                sessionId: remembered,
                priorSessionIds: listed?.priorSessionIds,
                status: listed?.status,
                runSequence: listed?.runSequence
              }, "chats");
              return;
            }
            selectView(returnViewRef.current);
          }}
          onSelectSection={(section) => {
            if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
            selectView(section);
          }}
          onOpenSetup={() => {
            if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
            selectView("setup");
          }}
          section={view}
        />
      )}
      {/* Hidden rather than unmounted while settings is open, so the chat list,
          search and setup state are where they were when Back is pressed. */}
      <div hidden={isSettingsView(view)} style={{ display: "contents" }}>
      <Sidebar
        activeChatId={activeSessionId}
        readAuthErrorChatId={readAuthFailure?.scope === JSON.stringify([tenantKey, activeSessionId]) ? activeSessionId ?? undefined : undefined}
        chats={listedChats}
        hasMoreChats={chats.length >= chatListLimits[chatView]}
        onLoadMoreChats={loadMoreChats}
        ownerChats={chatView === "all" ? listedChats : allChatOwners}
        unreadChatIds={unreadIds}
        // The New agent chat lives under Agents, so it is no draft row in the chat list.
        draftChatId={open !== null && open.sessionId === null && !onNewAgentPage ? open.key : null}
        pendingDraftChats={pendingDraftChats.filter((draft) => draft.recoveryOnly !== true).map((draft) =>
          draft.sessionId === activeSessionId && activeRuntime?.status !== undefined
            ? { ...draft, status: activeRuntime.status }
            : draft
        )}
        onNewChat={startNewChat}
        onSelectChat={selectChat}
        onSearch={setSearch}
        onSelectDraft={() => {
          if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
          selectView("chats");
        }}
        onSelectView={goToView}
        onOpenUsage={BILLING_SETTINGS ? () => {
          if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
          selectView("billing", "usage");
        } : undefined}
        onOpenSetupStep={(destination, connectionIntent) => {
          if (typeof window !== "undefined" && window.innerWidth <= 768) setSidebarHidden(true);
          openSetupDestination(destination, connectionIntent);
        }}
        search={search}
          onRenameChat={(sessionId, title) => onRenameChat(sessionId, title)}
          onDeleteChat={(sessionId) => onDeleteChat(sessionId)}
          onArchiveChat={onArchiveChat}
          onToggleSidebar={() => setSidebarHidden((hidden) => !hidden)}
          sidebarHidden={sidebarHidden}
          onSignOut={() => void signOut({ redirectUrl: "/sign-in" })}
        signOutEnabled
        automationsUnseen={automationsDot}
        tourUnseen={tourUnseenViews}
        chatView={chatView}
        setup={setup}
        setupRefresh={setupRefresh}
        onClaimSetupStep={claimSetupReward}
        onChatView={(next) => {
          chatViewRef.current = next;
          const request = chatListReads.current.begin();
          const requestedSearch = searchRef.current;
          const cached = requestedSearch.trim().length === 0 ? chatListCache.current[next] : undefined;
          if (cached !== undefined) {
            commitChatList(next, cached.chats, next === "all");
            prefetchAllChatsAfterMineLoad(next, requestedSearch);
            if (Date.now() - cached.storedAt < CHAT_LIST_FRESH_MS) {
              if (activeSessionId !== null && !cached.chats.some((chat) => chatIdOf(chat) === activeSessionId)) {
                openChat(draftChat());
              }
              return;
            }
          }
          const pending = next === "all" && requestedSearch.trim().length === 0
            && allChatsPrefetch.current?.tenant === tenantKeyRef.current
            ? allChatsPrefetch.current.promise
            : null;
          void (pending ?? refreshChats(request))
            .then((list) => {
              if (!chatListReads.current.isCurrent(request)) return;
              if (pending !== null) commitChatList(next, list, true);
              if (activeSessionId !== null && !list.some((chat) => chatIdOf(chat) === activeSessionId)) {
                openChat(draftChat());
              }
            })
            .catch((cause: unknown) => setError(messageFor(cause)));
        }}
        view={viewingAutomationConversation || viewingAgentCreation ? "automations" : view}
        rail={agentsColumnShown}
      />
      </div>
      <SidebarResizer />
      {!sidebarHidden && (
        <div
          className="sidebar-backdrop"
          onClick={() => setSidebarHidden(true)}
          aria-hidden="true"
        />
      )}
      {agentsColumnShown && (
        <AgentsColumn
          agents={automations}
          className={agentsListOnly ? "max-md:w-full" : "max-md:hidden"}
          drafting={viewingAgentCreation}
          // No agents is read again before it is believed, except while the first one is being made.
          loading={!automationsLoaded || (automations.length === 0 && automationsListError === null && !viewingAgentCreation && selectedAutomationId === null)}
          members={organization?.members ?? []}
          onNewAgent={() => leaveAgentSettings(() => openAgentCreation())}
          onRename={onRenameAgent}
          onOpenSection={(agentId, tab) => {
            // The page already open stays as it is, unsaved changes and all.
            if (agentId === columnAgentId && tab === agentSection) return;
            leaveAgentSettings(() => openAgentSection(tab, agentId));
          }}
          onSelect={(agentId) => leaveAgentSettings(() => openAgentPage(agentId))}
          selectedId={columnAgentId}
        />
      )}
      <ChatSearchDialog
        commands={chatSearchCommands}
        onOpenChange={setChatSearchOpen}
        onSelectChat={(chat) => selectChat(chatIdOf(chat), chat)}
        open={chatSearchOpen}
        view={chatView}
      />
      <ConfirmDialog
        cancelLabel="Keep editing"
        confirmLabel="Discard changes"
        description="Your changes have not been saved."
        onConfirm={() => {
          agentSettingsDirty.current = false;
          setAgentEditsDiscarded((count) => count + 1);
          pendingAgentLeave?.();
          setPendingAgentLeave(null);
        }}
        onOpenChange={(next) => {
          if (!next) setPendingAgentLeave(null);
        }}
        open={pendingAgentLeave !== null}
        title="Discard unsaved changes?"
      />

      {[
        ...[...backgroundDeliveries.entries()].map(([key, node]) =>
          cloneElement(node, { "aria-hidden": true, hidden: true, style: { display: "none" }, key })
        ),
        ...(workspaceNode === null ? [] : [workspaceNode])
      ]}
      {workspaceNode !== null ? null : sessionError === null && hydrationError === null && error === null ? (
        /* Nothing has arrived yet, so keep the shape of the page being opened on
           screen: a chat's turns and composer, or a page's own header and cards,
           until the first stored turns or the lightweight Eve cursor lands. */
        view === "chats" || agentsColumnShown ? (
          view === "chats" && (open === null ? loadingNewChat : open.sessionId === null) ? (
            <NewChatSkeleton sidebarHidden={sidebarHidden} onShowSidebar={() => setSidebarHidden(false)} />
          ) : (
            // An agent opens as its conversation, so Agents waits in a chat's shape beside its list,
            // or in its first run's shape when it has not run yet.
            <div className="workspace bare">
              <main className="main" aria-label="Chat workspace">
                {agentsColumnShown && pageAgent?.conversationId === null
                  ? <AgentFirstRunSkeleton enabled={pageAgent.enabled} />
                  : <ChatAppearanceProvider value={agentChatPage ? "agent" : "chat"}><ChatSkeleton /></ChatAppearanceProvider>}
              </main>
            </div>
          )
        ) : view === "automations" ? (
          /* Automations waits in the shape of its own list rather than the
             page's generic cards. It is a drawing of the pane, not the pane:
             this sits in a different part of the tree than the workspace, so
             the pane itself would be mounted twice and lose a form being
             filled in the moment the workspace arrived. */
          <div className="workspace bare">
            <main className="main" aria-label="Agents">
              <div className={`layout ${agentsLayout}`}>
                <AutomationsWaiting
                  onNewAutomation={() => {
                    window.history.pushState(window.history.state, "", pathForAutomation("new"));
                    setSelectedAutomationId("new");
                  }}
                  onOpenDirectory={() => {
                    window.history.pushState(
                      window.history.state,
                      "",
                      pathForAutomation(AUTOMATION_DIRECTORY_PATH_ID),
                    );
                    setSelectedAutomationId(AUTOMATION_DIRECTORY_PATH_ID);
                  }}
                />
              </div>
            </main>
          </div>
        ) : (
          <div className="workspace bare">
            <main className="main" aria-label="Loading page">
              <div className="layout">
                {view === "memory" ? (
                  // Memory draws its own two-column loader, the same one the pane shows.
                  <div className="pane-with-error"><MemoryPaneSkeleton /></div>
                ) : (
                  <PageSkeleton blocks={PAGE_SKELETONS[view]} label={PAGE_SKELETON_LABELS[view]} />
                )}
              </div>
            </main>
          </div>
        )
      ) : (
        <div className="workspace bare">
          <main className="main" aria-label="Chat workspace">
            <div className="layout">
              <div className="content">
                {sessionError !== null ? (
                  <ConsoleErrorCard
                    error={sessionError}
                    onRetry={loadSession}
                    onSignOut={() => void signOut({ redirectUrl: "/sign-in" })}
                  />
                ) : hydrationError !== null ? (
                  <div className="console-error-card">
                    <p className="console-error-title">{hydrationError}</p>
                    <div className="console-error-actions">
                      <button
                        className="button primary"
                        type="button"
                        onClick={() => setAttempt((count) => count + 1)}
                      >
                        Try again
                      </button>
                      <button className="button" type="button" onClick={() => openChat(draftChat())}>
                        New chat
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="composer-error">{error}</p>
                )}
              </div>
            </div>
          </main>
        </div>
      )}
      {open !== null && hydration !== null && pane === null && error !== null && (
        /* With a chat mounted the console error card is not on screen, so a
           failed chat action (a rename, a delete) surfaces here instead of
           dying silently. */
        <div className="chat-error-toast" role="alert">
          <p className="composer-error">{error}</p>
          <button aria-label="Dismiss error" className="chat-error-toast-close" onClick={() => setError(null)} type="button">
            <span aria-hidden="true">&#215;</span>
          </button>
        </div>
      )}
    </div>
    </AgentAvatarsProvider>
  );
}

const PANE_TITLES: Record<Exclude<ConsoleView, "chats">, string> = {
  automations: "Agents",
  setup: "Puffle setup",
  memory: "Memory",
  drives: "Puffle Drives",
  instructions: "Instructions",
  skills: "Skills",
  connections: "Plugins",
  models: "Models",
  environment: "Environment variables",
  mcp: "MCP",
  experimental: "Experimental",
  billing: "Subscription",
  organization: "Organization",
  members: "Members",
  account: "Account"
};

/** What the slack callback is telling the console, in words a person can act on. */
function installOutcomeOf(params: URLSearchParams): string | null {
  const oauth = params.get("oauth");
  if (oauth?.endsWith(":connected") === true) return `Connected to ${oauth.slice(0, -":connected".length)}.`;
  if (oauth?.endsWith(":failed") === true) return `Could not confirm the ${oauth.slice(0, -":failed".length)} connection. Try again.`;
  if (oauth === "cancelled") return "The connection was cancelled.";
  if (oauth === "invalid_state") return "That connection link expired. Try again.";
  const connected = params.get("slack");
  if (connected !== null) return `Connected to ${connected}.`;
  switch (params.get("error")) {
    case null:
      return null;
    case "slack_workspace_taken":
      return "That slack workspace already belongs to another account.";
    case "slack_bad_state":
      return "That install link had expired. Try Add to Slack again.";
    case "slack_oauth_not_configured":
      return "Slack is not configured on this deployment.";
    default:
      return "The channel connection did not finish. Try again.";
  }
}

/** The refusals a person can meet head-on, said in words rather than in codes. */
const REFUSALS: Record<string, string> = {
  authentication_unavailable: "Sign-in verification is temporarily unavailable. Please try again shortly.",
  sign_in_required: "That did not go through: the session needed a fresh sign-in. Try again.",
  tenant_suspended: "This account is suspended.",
  tenant_not_provisioned: "This account has no workspace yet.",
  tenant_provisioning_failed: "Creating your workspace failed. Please try again or contact support."
};
const NON_RETRYABLE_REFUSALS = new Set(["tenant_suspended"]);

const OPEN_CHAT_KEY = "console-open-chat";
/** What a tab on a new chat remembers, since that chat has no session yet. */
const NEW_CHAT_OPEN = "new";

function rememberOpenChat(sessionId: string | null): void {
  window.sessionStorage.setItem(OPEN_CHAT_KEY, sessionId ?? NEW_CHAT_OPEN);
}

function rememberedOpenChat(): string | null {
  return window.sessionStorage.getItem(OPEN_CHAT_KEY);
}

/** Whether a load with no chat in its address returns to a new chat rather than to Recents. */
function opensNewChat(): boolean {
  return new URLSearchParams(window.location.search).get("new") === "1" || rememberedOpenChat() === NEW_CHAT_OPEN;
}

function messageFor(cause: unknown): string {
  if (cause instanceof ApiError) return REFUSALS[cause.message] ?? cause.message;
  // A dropped request rejects with the browser's own words ("Failed to fetch").
  return sendFailureMessage(cause);
}

function sessionErrorFrom(cause: unknown): SessionError {
  if (cause instanceof ApiError) {
    const code = cause.message;
    const status = cause.status;
    const incident = typeof cause.details?.incident === "string" ? cause.details.incident : undefined;
    return {
      code,
      status,
      incident,
      message: REFUSALS[code] ?? (code.startsWith("request_failed_") ? "A server error occurred." : code),
      retryable: !NON_RETRYABLE_REFUSALS.has(code)
    };
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  return {
    code: "unknown",
    message,
    status: 0,
    retryable: true
  };
}

function supportHref(supportEmail: string, incident?: string): string {
  const subject = encodeURIComponent("Puffle support");
  const body = encodeURIComponent(
    incident ? `Issue reference: ${incident}\n\nWhat happened:` : "What happened:"
  );
  return `mailto:${supportEmail}?subject=${subject}&body=${body}`;
}

function ConsoleErrorCard({
  error,
  onRetry,
  onSignOut
}: {
  error: SessionError;
  onRetry: () => void;
  onSignOut: () => void;
}) {
  const supportEmail = useSupportEmail();
  return (
    <div className="console-error-card">
      <p className="console-error-title">{error.message}</p>
      {error.incident ? (
        <p className="console-error-incident">Reference: {error.incident}</p>
      ) : null}
      <div className="console-error-actions">
        {error.retryable ? (
          <button className="button primary" type="button" onClick={onRetry}>
            Try again
          </button>
        ) : null}
        <a className="button" href={supportHref(supportEmail, error.incident)}>
          Contact support
        </a>
        <button className="button" type="button" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    </div>
  );
}
