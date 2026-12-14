"use client";
import { selfhostIdentity } from "@/lib/identity-flag";

import { useIdentityOrganization, useIdentityOrganizationList, useIdentityUser } from "@/lib/identity";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useStableCallback } from "@/lib/use-stable-callback";

import {
  ensureOrganizationLogo,
  ensureProfilePicture,
  getSetup,
  CHAT_LIST_PAGE_SIZE,
  listArchivedChats,
  prefetchConsolePage,
  type ChatListView,
  type ChatSummary,
  type SetupConnectionIntent,
  type SetupDestination,
  type SetupStatus,
  type SetupStepId,
  type ChatOrigin
} from "@/lib/console-api";
import type { ConsoleView } from "@/lib/console-routes";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { DeleteChatDialog } from "./delete-chat-dialog";
import { profileFromUser } from "@/lib/profile";
import { chatLastActivity, longRelativeTime } from "@/lib/relative-time";
import { AccountMenu } from "./account-menu";
import { NAV_PANES } from "./console-navigation";
import { ChatActionsMenu } from "./chat-actions-menu";
import {
  AgentAvatarIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ComposeIcon,
  EllipsisVerticalIcon,
  GiftIcon,
  LoaderIcon,
  PanelIcon,
  SearchIcon,
  SlidersIcon,
  UserIcon,
  UsersIcon,
  XIcon
} from "@/components/ui/icons";
import { FeedbackDialog } from "./feedback-dialog";
import { ReferralDialog } from "./referral-dialog";
import { triggerConfettiBurst } from "./setup-pane";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { ChatAge } from "./chat-age";
import { OwnerAvatar } from "./owner-avatar";
import { ChatOriginBadge } from "./chat-origin-badge";
import { ChatParticipants } from "./chat-participants";
import { chatPeople } from "@/lib/channel-message";
import { useToast } from "@/components/ui/toast-indicator";
import { Hint } from "@/components/ui/hint";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { useShortcutAria } from "@/lib/use-keyboard-shortcut";
import { KEYBOARD_NAVIGATION_KEYS } from "@/lib/focus-modality";

/** The panes that live behind Settings, in the order the settings pane lists them. */
export const SETTINGS_VIEWS = ["organization", "members", "instructions", "memory", "skills", "models", "environment", "mcp", "experimental", "billing", "account"] as const;

export type ChatGroupByOption = "none" | "date" | "state" | "automations";
export type ChatSortOption = "activity" | "created" | "name";

const chatScopeMine = "__puffle_mine__";
const chatScopeAll = "__puffle_all__";

export type SettingsView = (typeof SETTINGS_VIEWS)[number];

export interface PendingSidebarChat {
  draftKey: string;
  sessionId?: string;
  /** The reopened chat can settle before its draft receipt or index arrives. */
  status?: ChatSummary["status"];
}

export function isSettingsView(view: ConsoleView): view is SettingsView {
  return (SETTINGS_VIEWS as readonly ConsoleView[]).includes(view);
}

export interface SidebarProps {
  view: ConsoleView;
  /** Icons only, for a page that keeps its own list beside the nav, such as Agents. */
  rail?: boolean;
  chats: ChatSummary[];
  /** Older chats exist past the end of `chats`. */
  hasMoreChats?: boolean;
  /** Reads the next page of older chats when the list is scrolled to its end. */
  onLoadMoreChats?: () => void;
  /** The cached All chats rows used to populate member scope choices. */
  ownerChats?: ChatSummary[];
  activeChatId: string | null;
  readAuthErrorChatId?: string;
  /** Chats with activity this browser has not read, dotted blue in the list. */
  unreadChatIds: ReadonlySet<string>;
  /** The open draft's stable key, retained through its first session assignment. It has a row once sent. */
  draftChatId: string | null;
  /** Sent drafts awaiting their server chat's index or receipt. */
  pendingDraftChats: readonly PendingSidebarChat[];
  onSelectView: (view: ConsoleView) => void;
  onSelectChat: (chatId: string) => void;
  /** Reopens the draft already in the list, rather than starting another one. */
  onSelectDraft: () => void;
  onNewChat: () => void;
  /** What the search field holds; the shell owns it because the server answers it. */
  search: string;
  onSearch: (search: string) => void;
  onSignOut: () => void;
  /** Opens the subscription usage tab from the account menu. */
  onOpenUsage?: () => void;
  signOutEnabled: boolean;
  /** True when an automation changed since this browser last had the pane open. */
  automationsUnseen: boolean;
  /** Pages whose Getting started tip the person has not seen yet. */
  tourUnseen?: ReadonlySet<ConsoleView>;
  chatView: ChatListView;
  onChatView: (view: ChatListView) => void;
  /** Server-owned setup status. It remains outside the scrollable chat list. */
  setup?: SetupStatus | null;
  /** Changes after an action that can complete a setup step. */
  setupRefresh?: number;
  /** Opens a checklist step through the same destination flow as the setup pane. */
  onOpenSetupStep?: (destination: SetupDestination, connectionIntent?: SetupConnectionIntent) => void;
  /** Claims a finished step's reward through the same flow as the setup pane. */
  onClaimSetupStep?: (stepId: SetupStepId) => Promise<void>;
  automationCountsByChat?: ReadonlyMap<string, number>;
  onRenameChat?: (sessionId: string, title: string) => void;
  onDeleteChat?: (sessionId: string) => void;
  /** Archives a chat out of the list, or brings an archived one back. */
  onArchiveChat?: (sessionId: string, archived: boolean) => void;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
}

const emptyAutomationCounts: ReadonlyMap<string, number> = new Map();

function getDateGroupLabel(dateString: string | null | undefined): string {
  if (!dateString) return "Older";
  const date = new Date(dateString);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const sevenDaysAgo = new Date(today);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  const thirtyDaysAgo = new Date(today);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const targetDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (targetDate.getTime() >= today.getTime()) {
    return "Today";
  } else if (targetDate.getTime() >= yesterday.getTime()) {
    return "Yesterday";
  } else if (targetDate.getTime() >= sevenDaysAgo.getTime()) {
    return "Previous 7 Days";
  } else if (targetDate.getTime() >= thirtyDaysAgo.getTime()) {
    return "Previous 30 Days";
  } else {
    return "Older";
  }
}

interface ChatGroup {
  id: string;
  label: string;
  chats: ChatSummary[];
}

function getChatGroups(
  chats: ChatSummary[],
  groupBy: ChatGroupByOption,
  sort: ChatSortOption,
  automationCountsByChat: ReadonlyMap<string, number>
): ChatGroup[] {
  if (groupBy === "none") {
    return [{ id: "none", label: "Recents", chats }];
  }

  if (groupBy === "date") {
    const groups: Record<string, ChatSummary[]> = {
      Today: [],
      Yesterday: [],
      "Previous 7 Days": [],
      "Previous 30 Days": [],
      Older: []
    };

    for (const chat of chats) {
      const dateField = sort === "created" ? chat.createdAt : chat.lastMessageAt ?? chat.updatedAt ?? chat.createdAt;
      const label = getDateGroupLabel(dateField);
      if (groups[label]) {
        groups[label].push(chat);
      } else {
        groups.Older.push(chat);
      }
    }

    const order = ["Today", "Yesterday", "Previous 7 Days", "Previous 30 Days", "Older"];
    return order
      .filter((label) => groups[label].length > 0)
      .map((label) => ({
        id: `date:${label}`,
        label,
        chats: groups[label]
      }));
  }

  if (groupBy === "state") {
    const running: ChatSummary[] = [];
    const waiting: ChatSummary[] = [];
    const failed: ChatSummary[] = [];
    const done: ChatSummary[] = [];

    for (const chat of chats) {
      if (chat.status === "running") {
        running.push(chat);
      } else if (chat.status === "waiting") {
        waiting.push(chat);
      } else if (chat.status === "failed") {
        failed.push(chat);
      } else {
        done.push(chat);
      }
    }

    const groups: ChatGroup[] = [];
    if (running.length > 0) groups.push({ id: "state:running", label: "Running", chats: running });
    if (waiting.length > 0) groups.push({ id: "state:waiting", label: "Waiting for you", chats: waiting });
    if (failed.length > 0) groups.push({ id: "state:failed", label: "Failed", chats: failed });
    if (done.length > 0) groups.push({ id: "state:done", label: "Done", chats: done });
    return groups.length > 0 ? groups : [{ id: "none", label: "Recents", chats: [] }];
  }

  if (groupBy === "automations") {
    const automations: ChatSummary[] = [];
    const regularChats: ChatSummary[] = [];
    for (const chat of chats) {
      const isAuto = (automationCountsByChat.get(chatIdOf(chat)) ?? 0) > 0;
      if (isAuto) {
        automations.push(chat);
      } else {
        regularChats.push(chat);
      }
    }
    const groups: ChatGroup[] = [];
    if (automations.length > 0) groups.push({ id: "auto:automations", label: "Agents", chats: automations });
    if (regularChats.length > 0) groups.push({ id: "auto:chats", label: "Chats", chats: regularChats });
    return groups.length > 0 ? groups : [{ id: "none", label: "Recents", chats: [] }];
  }

  return [{ id: "none", label: "Recents", chats }];
}

interface SidebarState {
  sidebarSetup: SetupStatus | null;
  claimingSetupStep: SetupStepId | null;
  openSetupGroups: ReadonlySet<string>;
  setupCollapsed: boolean;
  setupDismissed: boolean;
  selectedOwner: ChatOwner | null;
  keyboardNavigating: boolean;
  editingChatId: string | null;
  editingTitle: string;
  chatToDelete: ChatSummary | null;
  feedbackOpen: boolean;
  referralOpen: boolean;
  searchOpen: boolean;
  chatSort: ChatSortOption;
  chatGroupBy: ChatGroupByOption;
}

type SidebarAction =
  | { type: "setupLoaded"; setup: SetupStatus | null }
  | { type: "setupClaimChanged"; stepId: SetupStepId | null }
  | { type: "setupGroupToggled"; groupId: string }
  | { type: "workspaceChanged" }
  | { type: "setupPreferencesLoaded"; collapsed: boolean; dismissed: boolean }
  | { type: "setupCollapsedChanged"; collapsed: boolean }
  | { type: "setupDismissed" }
  | { type: "ownerSelected"; owner: ChatOwner | null }
  | { type: "keyboardNavigationChanged"; active: boolean }
  | { type: "renameStarted"; chatId: string; title: string }
  | { type: "renameTitleChanged"; title: string }
  | { type: "renameFinished" }
  | { type: "deleteSelected"; chat: ChatSummary | null }
  | { type: "feedbackChanged"; open: boolean }
  | { type: "referralChanged"; open: boolean }
  | { type: "searchVisibilityChanged"; open: boolean }
  | { type: "sortChanged"; sort: ChatSortOption }
  | { type: "groupByChanged"; groupBy: ChatGroupByOption };

function initialSidebarState(setup: SetupStatus | null): SidebarState {
  return {
    sidebarSetup: setup,
    claimingSetupStep: null,
    openSetupGroups: new Set(),
    setupCollapsed: false,
    setupDismissed: false,
    selectedOwner: null,
    keyboardNavigating: false,
    editingChatId: null,
    editingTitle: "",
    chatToDelete: null,
    feedbackOpen: false,
    referralOpen: false,
    searchOpen: false,
    chatSort: "activity",
    chatGroupBy: "none"
  };
}

function sidebarReducer(state: SidebarState, action: SidebarAction): SidebarState {
  switch (action.type) {
    case "setupLoaded":
      return state.sidebarSetup === action.setup ? state : { ...state, sidebarSetup: action.setup };
    case "setupClaimChanged":
      return { ...state, claimingSetupStep: action.stepId };
    case "setupGroupToggled": {
      const groups = new Set(state.openSetupGroups);
      if (groups.has(action.groupId)) groups.delete(action.groupId);
      else groups.add(action.groupId);
      return { ...state, openSetupGroups: groups };
    }
    case "workspaceChanged":
      return { ...state, sidebarSetup: null, openSetupGroups: new Set() };
    case "setupPreferencesLoaded":
      return { ...state, setupCollapsed: action.collapsed, setupDismissed: action.dismissed };
    case "setupCollapsedChanged":
      return { ...state, setupCollapsed: action.collapsed };
    case "setupDismissed":
      return { ...state, setupDismissed: true };
    case "ownerSelected":
      return state.selectedOwner === action.owner ? state : { ...state, selectedOwner: action.owner };
    case "keyboardNavigationChanged":
      return state.keyboardNavigating === action.active ? state : { ...state, keyboardNavigating: action.active };
    case "renameStarted":
      return { ...state, editingChatId: action.chatId, editingTitle: action.title };
    case "renameTitleChanged":
      return { ...state, editingTitle: action.title };
    case "renameFinished":
      return { ...state, editingChatId: null };
    case "deleteSelected":
      return { ...state, chatToDelete: action.chat };
    case "feedbackChanged":
      return { ...state, feedbackOpen: action.open };
    case "referralChanged":
      return { ...state, referralOpen: action.open };
    case "searchVisibilityChanged":
      return { ...state, searchOpen: action.open };
    case "sortChanged":
      return { ...state, chatSort: action.sort };
    case "groupByChanged":
      return { ...state, chatGroupBy: action.groupBy };
  }
}

interface ChatRowKeys {
  orgId: string | undefined;
  bySession: ReadonlyMap<string, string>;
}

interface ChatRowKeyInput {
  orgId: string | undefined;
  chats: readonly ChatSummary[];
  pendingKeysBySession: ReadonlyMap<string, string>;
}

function chatRowKeysReducer(state: ChatRowKeys, input: ChatRowKeyInput): ChatRowKeys {
  const sameOrg = state.orgId === input.orgId;
  let changed = !sameOrg;
  const bySession = new Map<string, string>();
  for (const chat of input.chats) {
    const sessionId = chatIdOf(chat);
    const previous = sameOrg ? state.bySession.get(sessionId) : undefined;
    const key = previous ?? chat.draftKey ?? input.pendingKeysBySession.get(sessionId) ?? chat.conversationKey;
    bySession.set(sessionId, key);
    if (previous !== key) changed = true;
  }
  return changed || state.bySession.size !== bySession.size ? { orgId: input.orgId, bySession } : state;
}

export function Sidebar({
  view,
  chats,
  hasMoreChats = false,
  onLoadMoreChats,
  activeChatId,
  readAuthErrorChatId,
  unreadChatIds,
  draftChatId,
  pendingDraftChats = [],
  onSelectView,
  onSelectChat,
  onSelectDraft,
  onNewChat,
  search,
  onSearch,
  onSignOut,
  onOpenUsage,
  signOutEnabled,
  automationsUnseen,
  tourUnseen,
  chatView,
  ownerChats = chats,
  onChatView,
  setup = null,
  setupRefresh = 0,
  onOpenSetupStep,
  onClaimSetupStep,
  automationCountsByChat = emptyAutomationCounts,
  onRenameChat,
  onDeleteChat,
  onArchiveChat,
  sidebarHidden,
  onToggleSidebar,
  rail = false
}: SidebarProps) {
  const { organization } = useIdentityOrganization();
  const newChatKeys = useShortcutAria("newChat");
  const { user } = useIdentityUser();
  const profile = user == null ? null : profileFromUser(user);
  const [state, dispatch] = useReducer(sidebarReducer, setup, initialSidebarState);
  const {
    sidebarSetup, claimingSetupStep, openSetupGroups, setupCollapsed, setupDismissed,
    selectedOwner, keyboardNavigating, editingChatId, editingTitle, chatToDelete,
    feedbackOpen, referralOpen, searchOpen, chatSort, chatGroupBy
  } = state;
  const { showToast } = useToast();
  // One identity per handler, so a memoized chat row re-renders only when its own data changes.
  const selectChat = useStableCallback(onSelectChat);
  const selectDraft = useStableCallback(onSelectDraft);
  const renameChat = useStableCallback((chatId: string, title: string) => onRenameChat?.(chatId, title));
  const removeChat = useStableCallback((chatId: string) => onDeleteChat?.(chatId));
  // The Archived view lists what archiving took out of Recents, read when it opens.
  const [archivedOpen, setArchivedOpen] = useState(false);
  // Archived grows a page at a time as its end scrolls into view. A new view or
  // search starts again from one page; `attempt` retries a page whose read failed.
  const archivedKey = `${chatView}\u0000${search}`;
  // The listed rows remember which view and search they answer, so another search never shows them.
  const [archivedList, setArchivedList] = useState<{ key: string; chats: ChatSummary[] } | null>(null);
  const archivedChats = archivedList?.key === archivedKey ? archivedList.chats : null;
  const setArchivedChats = (update: (list: ChatSummary[] | null) => ChatSummary[] | null) =>
    setArchivedList((current) => {
      const chats = update(current?.key === archivedKey ? current.chats : null);
      return chats === null ? null : { key: archivedKey, chats };
    });
  const [archivedRequest, setArchivedRequest] = useState({ key: archivedKey, limit: CHAT_LIST_PAGE_SIZE, attempt: 0 });
  const [archivedLoaded, setArchivedLoaded] = useState({ key: archivedKey, limit: CHAT_LIST_PAGE_SIZE });
  const archivedRequestLimit = archivedRequest.key === archivedKey ? archivedRequest.limit : CHAT_LIST_PAGE_SIZE;
  const archivedAttempt = archivedRequest.key === archivedKey ? archivedRequest.attempt : 0;
  const archivedLoadedLimit = archivedLoaded.key === archivedKey ? archivedLoaded.limit : CHAT_LIST_PAGE_SIZE;
  useEffect(() => {
    if (!archivedOpen) return;
    let live = true;
    // Rereads whenever Recents does, so a rename, delete, or refused unarchive shows here too.
    listArchivedChats(chatView, search, archivedRequestLimit)
      .then((list) => {
        if (!live) return;
        setArchivedList({ key: archivedKey, chats: list });
        setArchivedLoaded({ key: archivedKey, limit: archivedRequestLimit });
      })
      // A failed next page keeps the rows this search already listed; a failed new search lists nothing.
      .catch(() => {
        if (live) setArchivedList((current) => (current?.key === archivedKey ? current : { key: archivedKey, chats: [] }));
      });
    return () => { live = false; };
  }, [archivedOpen, archivedKey, chatView, search, chats, archivedRequestLimit, archivedAttempt]);
  const hasMoreArchived = archivedOpen && archivedChats !== null && archivedChats.length >= archivedLoadedLimit;
  const loadMoreArchived = useStableCallback(() => {
    setArchivedRequest((current) => ({
      key: archivedKey,
      limit: archivedLoadedLimit + CHAT_LIST_PAGE_SIZE,
      attempt: (current.key === archivedKey ? current.attempt : 0) + 1
    }));
  });
  const archiveChat = useStableCallback((chatId: string, archived: boolean) => {
    if (!archived) setArchivedChats((list) => list?.filter((chat) => chatIdOf(chat) !== chatId) ?? null);
    onArchiveChat?.(chatId, archived);
  });
  const rowCallbacks = useMemo(() => ({
    select: selectChat,
    selectDraft: () => selectDraft(),
    ignore: () => undefined,
    rename: renameChat,
    remove: removeChat,
    archive: archiveChat,
    startRename: (chatId: string, title: string) => dispatch({ type: "renameStarted", chatId, title }),
    renameTitleChange: (title: string) => dispatch({ type: "renameTitleChanged", title }),
    finishRename: () => dispatch({ type: "renameFinished" }),
    selectDelete: (chat: ChatSummary) => dispatch({ type: "deleteSelected", chat })
  }), [archiveChat, removeChat, renameChat, selectChat, selectDraft]);
  const claimSidebarStep = async (stepId: SetupStepId, button: HTMLButtonElement) => {
    if (onClaimSetupStep === undefined || claimingSetupStep !== null) return;
    dispatch({ type: "setupClaimChanged", stepId });
    try {
      await onClaimSetupStep(stepId);
      const rect = button.getBoundingClientRect();
      triggerConfettiBurst(rect.left + rect.width / 2, rect.top + rect.height / 2);
    } catch {
      showToast("Failed to claim setup reward", "error");
    } finally {
      dispatch({ type: "setupClaimChanged", stepId: null });
    }
  };
  const setupRead = useRef(0);
  const refreshSidebarSetup = useCallback(async () => {
    const read = ++setupRead.current;
    try {
      const fresh = await getSetup();
      if (read === setupRead.current) dispatch({ type: "setupLoaded", setup: fresh });
    } catch {}
  }, []);
  useEffect(() => {
    setupRead.current += 1;
    dispatch({ type: "workspaceChanged" });
  }, [organization?.id]);
  useEffect(() => {
    if (setup === null) return;
    setupRead.current += 1;
    dispatch({ type: "setupLoaded", setup });
  }, [setup]);
  useEffect(() => {
    void refreshSidebarSetup();
  }, [organization?.id, refreshSidebarSetup, setupRefresh]);
  // Collapsed and dismissed are per-viewer conveniences, remembered per org.
  const setupPrefKey = `puffle.setupSidebar.${organization?.id ?? "none"}`;
  // Read before paint: an effect would draw one frame of a card the person has
  // already dismissed, which is the flash they see on every reload.
  useLayoutEffect(() => {
    dispatch({
      type: "setupPreferencesLoaded",
      collapsed: readSetupPref(`${setupPrefKey}.collapsed`),
      dismissed: readSetupPref(`${setupPrefKey}.dismissed`)
    });
  }, [setupPrefKey]);
  const setupFinished = sidebarSetup !== null
    && sidebarSetup.total > 0
    && sidebarSetup.completed === sidebarSetup.total
    && sidebarSetup.groups.every((group) => group.steps.every((step) => step.complete && (step.reward === null || step.claimed)));
  const toggleSetupCollapsed = () => {
    writeSetupPref(`${setupPrefKey}.collapsed`, !setupCollapsed);
    dispatch({ type: "setupCollapsedChanged", collapsed: !setupCollapsed });
  };
  useEffect(() => {
    if (chats.length === 0) return;
    const firstChat = sidebarSetup?.groups.flatMap((group) => group.steps).find((step) => step.id === "first-chat");
    if (firstChat?.complete !== false) return;
    void refreshSidebarSetup();
  }, [chats.length, refreshSidebarSetup, sidebarSetup]);
  const loadMoreChats = useStableCallback(() => (archivedOpen ? loadMoreArchived() : onLoadMoreChats?.()));
  const listHasMore = archivedOpen ? hasMoreArchived : hasMoreChats;
  const chatListEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const end = chatListEnd.current;
    if (!listHasMore || end === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMoreChats();
    });
    observer.observe(end);
    return () => observer.disconnect();
  }, [archivedOpen, archivedChats?.length, archivedAttempt, chatView, chats.length, listHasMore, loadMoreChats]);
  const currentUserId = user?.id ?? null;
  const currentImageUrl = user?.hasImage ? user.imageUrl : null;
  // A person without a picture asks their sign-in provider for one once per
  // window, and Clerk's copy of them is reloaded so it shows without a refresh.
  const pictureAskedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!user || user.hasImage || pictureAskedFor.current === user.id) return;
    pictureAskedFor.current = user.id;
    void ensureProfilePicture()
      .then((picture) => (picture ? user.reload() : undefined))
      .catch(() => undefined);
  }, [user]);
  const accountMenuTrigger = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editingChatId) {
      const selectText = () => {
        if (renameInputRef.current) {
          renameInputRef.current.focus();
          renameInputRef.current.select();
        }
      };
      selectText();
      const timer = setTimeout(selectText, 50);
      return () => clearTimeout(timer);
    }
  }, [editingChatId]);

  // Search is an icon in the section's own head until it is asked for, so the
  // list starts at the top of the section rather than under a field that is
  // empty most of the time.
  const searchTrigger = useRef<HTMLButtonElement | null>(null);
  const recentsList = useRef<HTMLDivElement | null>(null);
  // Whether a pointer is pressed, so a blur it caused can wait for its click.
  const pointerHeld = useRef(false);
  // The list is already the answer to the search: matching happens in the
  // database, against titles and against what was said in each chat, because a
  // browser only holds the messages of chats it has opened.
  const searching = search.trim().length > 0;
  // A search is a question about the chats that exist, and the draft is not one
  // of them yet, so it stays out of the answer.
  const indexedDraftKeys = new Set(chats.flatMap((chat) => chat.draftKey === undefined ? [] : [chat.draftKey]));
  const indexedSessionIds = new Set(chats.map(chatIdOf));
  const pendingKeysBySession = new Map(pendingDraftChats.flatMap((draft) =>
    draft.sessionId === undefined ? [] : [[draft.sessionId, draft.draftKey] as const]));
  if (activeChatId !== null && draftChatId !== null) pendingKeysBySession.set(activeChatId, draftChatId);
  const [rowKeys, dispatchRowKeys] = useReducer(chatRowKeysReducer, {
    orgId: organization?.id, bySession: new Map<string, string>()
  });
  const rowKeyInput = { orgId: organization?.id, chats, pendingKeysBySession };
  const reconciledRowKeys = chatRowKeysReducer(rowKeys, rowKeyInput);
  if (reconciledRowKeys !== rowKeys) dispatchRowKeys(rowKeyInput);
  // An unsent draft is no chat yet, so like Devin it has no row: the row
  // appears when its first message is sent, and leaving an empty New chat
  // takes nothing out of the list.
  const unfilteredDraft = draftChatId !== null && !searching
    && pendingDraftChats.some((chat) => chat.draftKey === draftChatId)
    && !indexedDraftKeys.has(draftChatId)
    && !(activeChatId !== null && indexedSessionIds.has(activeChatId));
  const unfilteredPendingLooseDrafts = searching
    ? []
    : pendingDraftChats.filter((chat) => chat.draftKey !== draftChatId
      && !indexedDraftKeys.has(chat.draftKey)
      && !(chat.sessionId !== undefined && indexedSessionIds.has(chat.sessionId)));
  const ownerNameFor = (chat: ChatSummary): string =>
    (chat.ownerName === "You" && profile?.name ? profile.name : chat.ownerName) ?? "Member";
  // The signed-in person's own picture comes from clerk directly: the chat
  // list only carries pictures for rows it enriched, which excludes My chats.
  const ownerImageFor = (chat: ChatSummary) => chat.ownerId === currentUserId ? currentImageUrl : chat.ownerImageUrl;
  const owners = new Map<string, ChatOwner>();
  for (const chat of ownerChats) {
    if (chat.ownerId !== null && chat.ownerId !== currentUserId && !owners.has(chat.ownerId)) {
      owners.set(chat.ownerId, { id: chat.ownerId, name: ownerNameFor(chat), imageUrl: chat.ownerImageUrl });
    }
  }
  const people = [...owners.values()]
    .sort((left, right) => left.name.localeCompare(right.name));
  if (selectedOwner !== null && !people.some((person) => person.id === selectedOwner.id)) {
    people.push(selectedOwner);
    people.sort((left, right) => left.name.localeCompare(right.name));
  }
  const selectedScope = chatView === "mine"
    ? { label: "My chats", value: chatScopeMine }
    : selectedOwner === null
      ? { label: "All chats", value: chatScopeAll }
      : { label: selectedOwner.name, value: selectedOwner.id };

  const sortLabels: Record<ChatSortOption, string> = {
    activity: "Last activity",
    created: "Date created",
    name: "Name"
  };
  const sortLabel = sortLabels[chatSort] ?? "Last activity";

  const selectChatScope = (value: string) => {
    if (value === chatScopeMine) {
      dispatch({ type: "ownerSelected", owner: null });
      onChatView("mine");
      return;
    }
    dispatch({ type: "ownerSelected", owner: value === chatScopeAll ? null : people.find((person) => person.id === value) ?? null });
    onChatView("all");
  };

  const filteringByPerson = chatView === "all" && selectedOwner !== null;
  const scoped = (list: ChatSummary[]) => filteringByPerson ? list.filter((chat) => chat.ownerId === selectedOwner.id) : list;
  const sorted = (list: ChatSummary[]) => [...list].sort((a, b) => {
    switch (chatSort) {
      case "created": {
        const timeA = new Date(a.createdAt).getTime();
        const timeB = new Date(b.createdAt).getTime();
        return timeB - timeA;
      }
      case "name": {
        const titleA = a.title ?? "New chat";
        const titleB = b.title ?? "New chat";
        return titleA.localeCompare(titleB);
      }
      case "activity":
      default: {
        const timeA = new Date(a.lastMessageAt ?? a.updatedAt ?? a.createdAt).getTime();
        const timeB = new Date(b.lastMessageAt ?? b.updatedAt ?? b.createdAt).getTime();
        return timeB - timeA;
      }
    }
  });
  const visibleChats = sorted(scoped(chats));
  const visibleArchivedChats = archivedChats === null ? null : sorted(scoped(archivedChats));

  const chatGroups = getChatGroups(visibleChats, chatGroupBy, chatSort, automationCountsByChat);
  const groupLabels: Record<ChatGroupByOption, string> = {
    none: "Recents",
    date: "Date",
    state: "State",
    automations: "Agents"
  };
  const topHeaderLabel = archivedOpen ? "Archived" : groupLabels[chatGroupBy] ?? "Recents";

  const showDraft = unfilteredDraft && !filteringByPerson;
  const pendingLooseDrafts = filteringByPerson ? [] : unfilteredPendingLooseDrafts;

  const renderChatRow = (key: string, chat: ChatSummary | null, pending?: PendingSidebarChat) => {
    const chatId = chat === null ? pending?.sessionId ?? key : chatIdOf(chat);
    const openDraft = chat === null && key === draftChatId;
    const editing = editingChatId === chatId;
    return (
      <RecentsChatRow
        key={key}
        chat={chat}
        chatId={chatId}
        current={view === "chats" && (openDraft || chat?.draftKey === draftChatId || activeChatId === chatId)}
        status={chat?.status ?? (pending === undefined ? undefined : pending.status ?? "running")}
        readAuthFailed={readAuthErrorChatId === chatId}
        isUnread={chat !== null && unreadChatIds.has(chatId)}
        isAutomation={(automationCountsByChat.get(chatId) ?? 0) > 0}
        showCreatedDate={chatSort === "created"}
        chatView={chatView}
        editing={editing}
        editingTitle={editing ? editingTitle : ""}
        renameInputRef={renameInputRef}
        onRenameChat={onRenameChat === undefined ? undefined : rowCallbacks.rename}
        onSelectChat={chat === null ? (openDraft ? rowCallbacks.selectDraft : rowCallbacks.ignore) : rowCallbacks.select}
        disabled={chat === null && !openDraft}
        onDeleteChat={onDeleteChat === undefined ? undefined : rowCallbacks.remove}
        onArchiveChat={onArchiveChat === undefined || chat === null || !chat.canManage ? undefined : rowCallbacks.archive}
        onStartRename={rowCallbacks.startRename}
        onRenameTitleChange={rowCallbacks.renameTitleChange}
        onFinishRename={rowCallbacks.finishRename}
        onSelectDelete={rowCallbacks.selectDelete}
        ownerName={chat === null ? "" : ownerNameFor(chat)}
        ownerImageUrl={chat === null ? null : ownerImageFor(chat) ?? null}
      />
    );
  };

  useEffect(() => {
    const noteKeyboardNavigation = (event: KeyboardEvent) => {
      if (KEYBOARD_NAVIGATION_KEYS.has(event.key)) dispatch({ type: "keyboardNavigationChanged", active: true });
    };
    const notePointerNavigation = () => dispatch({ type: "keyboardNavigationChanged", active: false });
    document.addEventListener("keydown", noteKeyboardNavigation);
    document.addEventListener("pointerdown", notePointerNavigation);
    return () => {
      document.removeEventListener("keydown", noteKeyboardNavigation);
      document.removeEventListener("pointerdown", notePointerNavigation);
    };
  }, []);
  useEffect(() => {
    const press = () => { pointerHeld.current = true; };
    const release = () => { pointerHeld.current = false; };
    document.addEventListener("pointerdown", press, true);
    document.addEventListener("pointerup", release, true);
    document.addEventListener("pointercancel", release, true);
    return () => {
      document.removeEventListener("pointerdown", press, true);
      document.removeEventListener("pointerup", release, true);
      document.removeEventListener("pointercancel", release, true);
    };
  }, []);
  useEffect(() => {
    if (chatView !== "all") dispatch({ type: "ownerSelected", owner: null });
  }, [chatView]);

  return (
    <TooltipProvider delayDuration={150}>
      <aside className={`sidebar${rail ? " rail" : ""}`} aria-label="Main navigation">
      <header className="sidebar-head">
        <WorkspaceSwitcher rail={rail} />
        <button
          aria-expanded={!sidebarHidden}
          aria-label="Collapse sidebar"
          className="icon-button sidebar-collapse-button"
          onClick={onToggleSidebar}
          type="button"
        >
          <PanelIcon />
        </button>
      </header>
      <nav className="nav-main" aria-label="primary">
        {/* New chat is a row of this nav rather than a button above it: it goes
            to the same kind of place the rows below it do, so it reads as one of
            them instead of as a control of its own. */}
        <Hint label={rail ? "New chat" : ""} shortcut={rail ? "newChat" : undefined} side="right">
          <button aria-keyshortcuts={newChatKeys} aria-label={rail ? "New chat" : undefined} className="nav-item new-chat" data-tour="nav-chats" type="button" onClick={onNewChat}>
            <ComposeIcon className="nav-icon" />
            <span className="nav-label">New chat</span>
            <ShortcutKeys aria-hidden="true" className="nav-shortcut" shortcut="newChat" />
          </button>
        </Hint>
        {NAV_PANES.map(({ view: paneView, label, Icon }) => {
          const current = view === paneView;
          const isAutomations = paneView === "automations";
          return (
            <Hint key={paneView} label={rail ? label : ""} side="right">
            <button
              className={`nav-item${current ? " active" : ""}`}
              data-tour={`nav-${paneView}`}
              type="button"
              aria-current={current}
              aria-label={rail ? label : undefined}
              onClick={() => onSelectView(paneView)}
              onPointerEnter={current ? undefined : () => prefetchConsolePage(paneView)}
            >
              <Icon className="nav-icon" />
              <span className="nav-label">{label}</span>
              {/* A nav row carries its own dot, codex style, when what is behind
                it changed since this browser last looked: an automation edited
                or paused elsewhere is news the row can say without a word. */}
              {isAutomations && automationsUnseen && !current ? (
                <span aria-label="Agents changed" className="nav-dot unread" />
              ) : tourUnseen?.has(paneView) === true && !current && (
                // A quieter dot: something here the person has not looked at yet.
                <span aria-label={`New in ${label}`} className="nav-dot tour" />
              )}
            </button>
            </Hint>
          );
        })}
      </nav>

      <section className="nav-group" aria-labelledby="chats-heading">
        <div className="nav-group-head">
          {/* Recents, not Chats: the list is newest first, so what it is is
              when it happened. */}
          <h2 className="nav-group-title" id="chats-heading">
            {topHeaderLabel}
          </h2>
          <span className="nav-group-head-actions">
            <span className="nav-group-actions">
              <Hint label="Search chats">
                <button
                  aria-controls={searchOpen ? "chat-keyword-search" : undefined}
                  aria-expanded={searchOpen}
                  aria-label="Search chats"
                  className="nav-group-action"
                  onClick={() => {
                    if (searchOpen) onSearch("");
                    dispatch({ type: "searchVisibilityChanged", open: !searchOpen });
                  }}
                  ref={searchTrigger}
                  type="button"
                >
                  <SearchIcon className="nav-action-icon" />
                </button>
              </Hint>
              {organization !== null && (
                <>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Hint label={selectedScope.label}>
                      <button
                        aria-label={`Chat scope: ${selectedScope.label}`}
                        className={`chat-scope-filter-trigger focus:outline-none focus-visible:outline-none${keyboardNavigating ? " keyboard-focus-visible" : ""}`}
                        type="button"
                      >
                        {selectedScope.value === chatScopeMine ? (
                          <UserIcon className="nav-action-icon" />
                        ) : selectedScope.value === chatScopeAll ? (
                          <UsersIcon className="nav-action-icon" />
                        ) : (
                          <OwnerAvatar className="nav-action-icon text-[7px]" imageUrl={selectedOwner?.imageUrl} name={selectedScope.label} />
                        )}
                        <ChevronDownIcon aria-hidden="true" className="chat-scope-filter-chevron" />
                      </button>
                    </Hint>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup onValueChange={selectChatScope} value={selectedScope.value}>
                      <DropdownMenuRadioItem aria-label="My chats" value={chatScopeMine}>
                        <UserIcon aria-hidden="true" />
                        My chats
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="All chats" value={chatScopeAll}>
                        <UsersIcon aria-hidden="true" />
                        All chats
                      </DropdownMenuRadioItem>
                      {people.map((person) => (
                        <DropdownMenuRadioItem aria-label={person.name} key={person.id} value={person.id}>
                          <OwnerAvatar className="size-4 text-[7px]" imageUrl={person.imageUrl} name={person.name} />
                          {person.name}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Hint label="Sort and group">
                      <button
                        aria-label={`Sort and group chats: ${sortLabel}${chatGroupBy !== "none" ? ` · Grouped by ${chatGroupBy}` : ""}`}
                        className={`nav-group-action focus:outline-none focus-visible:outline-none${keyboardNavigating ? " keyboard-focus-visible" : ""}`}
                        type="button"
                      >
                        <SlidersIcon className="nav-action-icon" />
                      </button>
                    </Hint>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuLabel>
                      Group by
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      onValueChange={(value) => dispatch({ type: "groupByChanged", groupBy: value as ChatGroupByOption })}
                      value={chatGroupBy}
                    >
                      <DropdownMenuRadioItem aria-label="Date" disabled={archivedOpen} value="date">Date</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="State" disabled={archivedOpen} value="state">State</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="Agents" disabled={archivedOpen} value="automations">Agents</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="None" disabled={archivedOpen} value="none">None</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    <DropdownMenuSeparator />
                    <DropdownMenuLabel>
                      Sort
                    </DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      onValueChange={(value) => dispatch({ type: "sortChanged", sort: value as ChatSortOption })}
                      value={chatSort}
                    >
                      <DropdownMenuRadioItem aria-label="Last activity" value="activity">Last activity</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="Date created" value="created">Date created</DropdownMenuRadioItem>
                      <DropdownMenuRadioItem aria-label="Name" value="name">Name</DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                    {onArchiveChat !== undefined && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuCheckboxItem
                          checked={archivedOpen}
                          onCheckedChange={(checked) => {
                            setArchivedOpen(checked === true);
                            if (checked !== true) setArchivedList(null);
                          }}
                        >
                          Show archived
                        </DropdownMenuCheckboxItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
                </>
              )}
            </span>
            {/* New chat stays beside Recents without hover: starting a chat is
                the head's one standing action, so it does not wait for a
                pointer the way the filters do. */}
            <Hint label="New chat" shortcut="newChat">
              <button
                aria-keyshortcuts={newChatKeys}
                aria-label="New chat"
                className="nav-group-action"
                onClick={onNewChat}
                type="button"
              >
                <ComposeIcon className="nav-action-icon" />
              </button>
            </Hint>
          </span>
        </div>
        {searchOpen && (
          <div className="nav-search recents-search">
            <SearchIcon className="nav-search-icon" />
            <input
              aria-label="Search chats"
              autoFocus
              className="nav-search-input"
              id="chat-keyword-search"
              maxLength={200}
              onBlur={(event) => {
                // An empty search closes when focus leaves it; the search button toggles on its own.
                if (search !== "" || event.relatedTarget === searchTrigger.current) return;
                const close = () => dispatch({ type: "searchVisibilityChanged", open: false });
                // Mid-press, close after the click lands so the rows do not move under the pointer.
                if (pointerHeld.current) window.addEventListener("pointerup", () => window.setTimeout(close), { once: true });
                else close();
              }}
              onChange={(event) => onSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  onSearch("");
                  dispatch({ type: "searchVisibilityChanged", open: false });
                  searchTrigger.current?.focus();
                }
              }}
              placeholder="Search chats by keyword"
              type="search"
              value={search}
            />
          </div>
        )}
        <div className="nav-list recents-list" ref={recentsList} role="list">
          {/* A single keyed list lets a draft become its indexed chat in place. */}
          {archivedOpen ? (
            visibleArchivedChats === null ? null : visibleArchivedChats.length === 0 ? (
              <p className="session-empty">No archived chats</p>
            ) : visibleArchivedChats.map((chat) => renderChatRow(`archived-${chatIdOf(chat)}`, chat))
          ) : [
            ...(showDraft && draftChatId !== null
              ? [renderChatRow(draftChatId, null, pendingDraftChats.find((chat) => chat.draftKey === draftChatId))]
              : []),
            ...pendingLooseDrafts.map((chat) => renderChatRow(chat.draftKey, null, chat)),
            ...chatGroups.flatMap((group, groupIndex) => [
              ...(chatGroupBy !== "none" ? [
                <div
                  key={`group-${group.id}`}
                  className={`nav-group-subhead ml-[9px] mt-[14px] mb-0.5 flex h-[22px] items-center text-body text-muted-foreground${groupIndex === 0 ? " !mt-1" : ""}`}
                  role="presentation"
                >
                  {group.label}
                </div>
              ] : []),
              ...group.chats.map((chat) => renderChatRow(reconciledRowKeys.bySession.get(chatIdOf(chat)) ?? chat.conversationKey, chat))
            ])
          ]}
          {/* An empty list says it is empty by being empty: the only thing worth
              a line of text here is a search that matched nothing, because that
              looks the same as a list that has nothing in it. */}
          {!archivedOpen && visibleChats.length === 0 && !showDraft && pendingLooseDrafts.length === 0 && searching && (
            <p className="session-empty">No chats match that search</p>
          )}
          {listHasMore && <div ref={chatListEnd} aria-hidden="true" className="h-px shrink-0" />}
        </div>
        <RecentsScrollbar listRef={recentsList} />
      </section>

      {/* Dismissing is only offered once setup is finished, and it is for good:
          after it the card stays gone (setup is still in the account menu),
          whatever the setup read says while it loads. Until the organization is
          known its preference is not either, so the card waits for it. */}
      {organization != null && !setupDismissed && (
      <section className={`setup-sidebar-card${view === "setup" ? " active" : ""}${setupCollapsed ? " collapsed" : ""}`} aria-label="Puffle setup checklist">
        <div
          className={`setup-sidebar-card-head${setupFinished ? "" : " toggles"}`}
          onClick={(event) => {
            // A click anywhere else on the header toggles the checklist; its buttons keep their own jobs.
            if (setupFinished || (event.target as Element).closest("button") !== null) return;
            toggleSetupCollapsed();
          }}
        >
        <button
          aria-current={view === "setup" ? "page" : undefined}
          aria-label="Open Puffle setup"
          className="setup-sidebar-open-button"
          data-tour="nav-setup"
          data-tour-outline-gap="0"
          type="button"
          onClick={() => onSelectView("setup")}
        >
          <span className="setup-sidebar-title">
            <span>Puffle setup</span>
            <ArrowUpRightIcon aria-hidden="true" className="setup-sidebar-open" />
          </span>
        </button>
          {sidebarSetup !== null && (
            <span className="setup-sidebar-total">
              <span
                aria-label="Puffle setup progress"
                aria-valuemax={sidebarSetup.total}
                aria-valuemin={0}
                aria-valuenow={sidebarSetup.completed}
                className="setup-sidebar-ring"
                role="progressbar"
              >
                <svg aria-hidden="true" viewBox="0 0 20 20">
                  <circle className="setup-sidebar-ring-track" cx="10" cy="10" r="8" />
                  <circle
                    className="setup-sidebar-ring-value"
                    cx="10"
                    cy="10"
                    pathLength="100"
                    r="8"
                    strokeDasharray={`${sidebarSetup.total === 0 ? 0 : (sidebarSetup.completed / sidebarSetup.total) * 100} 100`}
                  />
                </svg>
              </span>
              <span>{sidebarSetup.completed} / {sidebarSetup.total}</span>
            </span>
          )}
        {setupFinished ? (
          <button
            aria-label="Hide Puffle setup"
            className="setup-sidebar-action"
            type="button"
            onClick={() => {
              writeSetupPref(`${setupPrefKey}.dismissed`, true);
              dispatch({ type: "setupDismissed" });
            }}
          >
            <XIcon aria-hidden="true" />
          </button>
        ) : (
          <button
            aria-controls="setup-sidebar-details"
            aria-expanded={!setupCollapsed}
            aria-label={setupCollapsed ? "Expand Puffle setup" : "Collapse Puffle setup"}
            className="setup-sidebar-action"
            type="button"
            onClick={toggleSetupCollapsed}
          >
            <ChevronDownIcon aria-hidden="true" className="setup-sidebar-action-chevron" />
          </button>
        )}
        </div>
        {!setupCollapsed && (
        <div aria-label="Puffle setup checklist details" className="setup-sidebar-card-content" id="setup-sidebar-details" role="region" tabIndex={0}>
          {sidebarSetup?.rewardSummary !== null && sidebarSetup?.rewardSummary !== undefined && (
            <p className="setup-sidebar-reward">
              <GiftIcon aria-hidden="true" />
              <span><strong>{sidebarSetup.rewardSummary.claimed}</strong> earned of {sidebarSetup.rewardSummary.total}</span>
            </p>
          )}
          {sidebarSetup?.groups.map((group) => {
            const expanded = openSetupGroups.has(group.id);
            const stepListId = `setup-sidebar-steps-${group.id}`;
            return (
              <div className="setup-sidebar-group" key={group.id}>
                <button
                  aria-controls={stepListId}
                  aria-expanded={expanded}
                  aria-label={`Toggle ${group.title}`}
                  className={`setup-sidebar-group-trigger${group.total > 0 && group.completed === group.total ? " complete" : ""}`}
                  type="button"
                  onClick={() => {
                    dispatch({ type: "setupGroupToggled", groupId: group.id });
                  }}
                >
                  <span className="setup-sidebar-group-name">{group.title}</span>
                  <span className="setup-sidebar-group-count">{group.completed} / {group.total}</span>
                  <ChevronRightIcon aria-hidden="true" className={`setup-sidebar-group-chevron${expanded ? " open" : ""}`} />
                </button>
                {expanded && (
                  <div className="setup-sidebar-steps" id={stepListId}>
                    {group.steps.map((step) => (
                      step.complete ? (
                        <div className="setup-sidebar-step complete" key={step.id}>
                          <span aria-label="Completed" className="setup-sidebar-step-status" role="img"><CheckIcon aria-hidden="true" /></span>
                          <span className="setup-sidebar-step-title">{step.title}</span>
                          {step.reward !== null && (
                            !step.claimed && sidebarSetup?.canClaim === true && onClaimSetupStep !== undefined ? (
                              <button
                                aria-label={`Claim ${step.reward.label}`}
                                className="setup-sidebar-step-claim"
                                disabled={claimingSetupStep !== null}
                                type="button"
                                onClick={(event) => void claimSidebarStep(step.id, event.currentTarget)}
                              >
                                {claimingSetupStep === step.id ? <LoaderIcon aria-hidden="true" className="animate-spin" /> : step.reward.label}
                              </button>
                            ) : (
                              step.claimed ? (
                                <span aria-label="Claimed" className="setup-sidebar-step-claimed" role="img"><CheckIcon aria-hidden="true" /></span>
                              ) : (
                                <span className="setup-sidebar-step-reward">{step.reward.label}</span>
                              )
                            )
                          )}
                        </div>
                      ) : (
                        <button
                          aria-label={`Open setup step: ${step.title}`}
                          className="setup-sidebar-step"
                          key={step.id}
                          type="button"
                          onClick={() => {
                            if (onOpenSetupStep !== undefined) onOpenSetupStep(step.destination, step.connectionIntent);
                            else onSelectView("setup");
                          }}
                        >
                          <span aria-label="Not completed" className="setup-sidebar-step-status" role="img" />
                          <span className="setup-sidebar-step-title">{step.title}</span>
                          <ArrowUpRightIcon aria-hidden="true" className="setup-sidebar-step-open" />
                        </button>
                      )
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        )}
      </section>
      )}

      {profile !== null && profile.name.length > 0 && (
        <footer className="sidebar-footer">
          <AccountMenu
            imageUrl={currentImageUrl}
            name={profile.name}
            onOpenSettings={() => onSelectView(SETTINGS_VIEWS[0])}
            onOpenUsage={onOpenUsage}
            onOpenSetup={() => onSelectView("setup")}
            onSendFeedback={() => dispatch({ type: "feedbackChanged", open: true })}
            onOpenReferral={selfhostIdentity ? undefined : () => dispatch({ type: "referralChanged", open: true })}
            onVerifyEmail={selfhostIdentity ? () => window.location.assign("/self-host/verify-email") : undefined}
            triggerRef={accountMenuTrigger}
            onSignOut={onSignOut}
            signOutEnabled={signOutEnabled}
          />
        </footer>
      )}
    </aside>

    {feedbackOpen && <FeedbackDialog onClose={() => dispatch({ type: "feedbackChanged", open: false })} />}
    {!selfhostIdentity && referralOpen && <ReferralDialog returnFocusRef={accountMenuTrigger} onClose={() => dispatch({ type: "referralChanged", open: false })} />}

    <DeleteChatDialog
      open={chatToDelete !== null}
      onCancel={() => dispatch({ type: "deleteSelected", chat: null })}
      onConfirm={() => {
        if (chatToDelete !== null && onDeleteChat !== undefined) {
          onDeleteChat(chatIdOf(chatToDelete));
          dispatch({ type: "deleteSelected", chat: null });
        }
      }}
    />
    </TooltipProvider>
  );
}

function readSetupPref(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

function writeSetupPref(key: string, value: boolean): void {
  try {
    if (value) window.localStorage.setItem(key, "true");
    else window.localStorage.removeItem(key);
  } catch {}
}

/** Eight dots around a ring, each fading behind the one ahead as it turns. */
function RecentsChatSpinner() {
  return (
    <svg aria-hidden="true" className="recents-chat-spinner size-3.5 shrink-0" viewBox="0 0 14 14">
      {Array.from({ length: 8 }, (_, index) => {
        const angle = (index * Math.PI) / 4;
        return (
          <circle
            cx={7 + 5.4 * Math.sin(angle)}
            cy={7 - 5.4 * Math.cos(angle)}
            fill="currentColor"
            key={index}
            opacity={index === 0 ? 0 : 0.3 + (index / 7) * 0.7}
            r={0.55 + (index / 7) * 0.65}
          />
        );
      })}
    </svg>
  );
}

/**
 * The slot before a chat's title says only whether puffle is working in it:
 * a turning ring of dots while it runs, a quiet dot otherwise. Anything that
 * wants the person goes to the dot at the row's end instead.
 */
function RecentsChatStatusDot({ isRunning }: { isRunning: boolean }) {
  const label = isRunning ? "AI is processing" : "Idle";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="agent-state w-3.5 h-5 shrink-0 flex items-center justify-center">
          {isRunning ? (
            <span aria-label={label} className="flex items-center justify-center shrink-0 text-[#8d8d8d] dark:text-neutral-500" role="status">
              <RecentsChatSpinner />
            </span>
          ) : (
            <span aria-label={label} className="flex items-center justify-center shrink-0">
              <svg className="size-[3px] shrink-0 text-[#cacaca] dark:text-neutral-600 group-hover/recents-item:text-neutral-400 dark:group-hover/recents-item:text-neutral-500 transition-colors" viewBox="0 0 6 6">
                <circle cx="3" cy="3" r="3" fill="currentColor" />
              </svg>
            </span>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={6} className="text-caption">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

const RECENTS_CHAT_STATUSES = {
  queued: { text: "Queued", tone: "text-[#7d7d7d] dark:text-neutral-400" },
  running: { text: "Working", tone: "text-[#7d7d7d] dark:text-neutral-400" },
  waiting: { text: "Waiting for your decision", tone: "text-[#E7934D]" },
  done: { text: "Done", tone: "text-[#7d7d7d] dark:text-neutral-400" },
  failed: { text: "Failed", tone: "text-[#E24C44]" },
  stopped: { text: "Stopped", tone: "text-[#7d7d7d] dark:text-neutral-400" }
} satisfies Record<ChatSummary["status"], { text: string; tone: string }>;

// One shared minute clock for every row's "37 minutes ago", so ages move without refetching the list.
const minuteListeners = new Set<() => void>();
let minuteTimer: ReturnType<typeof setInterval> | null = null;
function subscribeMinute(listener: () => void): () => void {
  minuteListeners.add(listener);
  minuteTimer ??= setInterval(() => minuteListeners.forEach((notify) => notify()), 60_000);
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size === 0 && minuteTimer !== null) {
      clearInterval(minuteTimer);
      minuteTimer = null;
    }
  };
}
const currentMinute = () => Math.floor(Date.now() / 60_000);

/** The line under a chat's title: what puffle is doing there, or how long a finished chat has been quiet, then where it came from. */
function RecentsChatStatusLine({
  status,
  readAuthFailed,
  activityAt,
  origin
}: {
  status: ChatSummary["status"] | undefined;
  readAuthFailed: boolean;
  activityAt: string | null;
  /** Where the chat came from and who is in it: a connected app or Slack logo, then the channel's people, after the status. */
  origin?: ChatOrigin;
}) {
  const minute = useSyncExternalStore(subscribeMinute, currentMinute, currentMinute);
  const showOrigin = origin !== undefined && origin.channel !== "web";
  const people = chatPeople(origin);
  const showParticipants = people.length > 0;
  if (status === undefined && !readAuthFailed && !showOrigin && !showParticipants) return null;
  const { text, tone } = readAuthFailed
    ? { text: "Access error", tone: RECENTS_CHAT_STATUSES.failed.tone }
    : status === undefined
    ? { text: "", tone: "" }
    : status === "done"
      ? { text: longRelativeTime(activityAt, Math.max(Date.now(), minute * 60_000)) ?? "", tone: RECENTS_CHAT_STATUSES.done.tone }
      : RECENTS_CHAT_STATUSES[status];
  return (
    <div className="recents-chat-status-row flex h-4 min-w-0 items-center gap-1 text-[12px] leading-4">
      {text !== "" && (
        <span aria-hidden="true" className={`recents-chat-status min-w-0 truncate ${tone}`}>
          {text}
        </span>
      )}
      {showOrigin && (
        <>
          {text !== "" && <RecentsChatStatusSeparator />}
          <ChatOriginBadge compact origin={origin} />
        </>
      )}
      {showParticipants && (
        <>
          {(text !== "" || showOrigin) && <RecentsChatStatusSeparator />}
          <ChatParticipants compact participants={people} />
        </>
      )}
    </div>
  );
}

function RecentsChatStatusSeparator() {
  return <span aria-hidden="true" className="shrink-0 text-[#7d7d7d] dark:text-neutral-400">·</span>;
}

/** The dot at a row's end: the chat wants an answer, failed, or has news. */
function RecentsChatAttentionDot({
  isWaiting,
  isFailed,
  isUnread,
  besideActions,
  menuOpen = false
}: {
  isWaiting: boolean;
  isFailed: boolean;
  isUnread: boolean;
  /** Nothing else trails the row, so the dot steps aside for the menu button on hover. */
  besideActions: boolean;
  menuOpen?: boolean;
}) {
  const attention = isWaiting
    ? { label: RECENTS_CHAT_STATUSES.waiting.text, tone: RECENTS_CHAT_STATUSES.waiting.tone }
    : isFailed
      ? { label: "Failed", tone: "text-[#E24C44]" }
      : isUnread
        ? { label: "Unread", tone: "text-[#467AF6]" }
        : null;
  if (attention === null) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          aria-label={attention.label}
          className={`recents-chat-attention flex items-center justify-center size-5 shrink-0${
            !besideActions ? "" : menuOpen ? " mr-5" : " group-hover/recents-item:mr-5 group-focus-within/recents-item:mr-5"
          }`}
          role={isWaiting ? "status" : undefined}
        >
          <svg className={`size-2 shrink-0 ${attention.tone}`} viewBox="0 0 6 6">
            <circle cx="3" cy="3" r="3" fill="currentColor" />
          </svg>
        </span>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={6} className="text-caption">
        {attention.label}
      </TooltipContent>
    </Tooltip>
  );
}

function formatChatCreatedDate(value: string | null | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" })
  }).format(date);
}

/**
 * One Recents row. Memoized, and given only plain values and stable handlers,
 * because the list holds up to a hundred rows and the shell re-renders on
 * every page switch: a row renders again only when something it shows changed.
 */
const RecentsChatRow = memo(function RecentsChatRow({
  chat,
  chatId,
  current,
  status,
  readAuthFailed,
  isUnread,
  isAutomation,
  showCreatedDate,
  chatView,
  editing,
  editingTitle,
  renameInputRef,
  onRenameChat,
  onSelectChat,
  onDeleteChat,
  onArchiveChat,
  onStartRename,
  onRenameTitleChange,
  onFinishRename,
  onSelectDelete,
  ownerName,
  ownerImageUrl,
  disabled = false
}: {
  chat: ChatSummary | null;
  chatId: string;
  /** The chat open in the workspace right now. */
  current: boolean;
  status: ChatSummary["status"] | undefined;
  readAuthFailed: boolean;
  isUnread: boolean;
  isAutomation: boolean;
  showCreatedDate: boolean;
  chatView: ChatListView;
  editing: boolean;
  editingTitle: string;
  renameInputRef: React.RefObject<HTMLInputElement | null>;
  onRenameChat?: (id: string, title: string) => void;
  onSelectChat: (id: string) => void;
  onDeleteChat?: (id: string) => void;
  onArchiveChat?: (id: string, archived: boolean) => void;
  onStartRename: (id: string, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onFinishRename: () => void;
  onSelectDelete: (chat: ChatSummary) => void;
  ownerName: string;
  ownerImageUrl: string | null;
  disabled?: boolean;
}) {
  const [isMenuOpen, updateMenuOpen] = useReducer((_: boolean, open: boolean) => open, false);
  // Kept for the row's life, so indexing mid-entrance does not cut it short.
  const [mountedUnindexed] = useState(chat === null);
  const isRunning = !readAuthFailed && (status === "running" || status === "queued");
  const isWaiting = status === "waiting";
  const isFailed = status === "failed" || readAuthFailed;
  const chatTitle = chat?.title ?? "New chat";
  const isActive = current || isMenuOpen;
  // Keep navigation a native button, with editing and menu controls outside it.
  const ChatControl = editing ? "div" : "button";

  return (
    <div
      className={`agent-item recents-chat-row group/recents-item relative flex items-start w-full cursor-pointer select-none text-left${mountedUnindexed ? " recents-chat-row-new" : ""}${isActive ? " active" : ""}${isUnread ? " unread" : ""}`}
      role="listitem"
    >
      <ChatControl
        aria-label={editing ? undefined : chat === null && isRunning ? "Starting chat" : `Open chat: ${chatTitle}`}
        aria-disabled={disabled || undefined}
        aria-current={current ? "page" : undefined}
        className="recents-chat-control flex min-w-0 flex-1 items-start gap-2.5 text-left !bg-transparent !p-0 rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        data-chat-id={chatId}
        onClick={editing ? undefined : () => onSelectChat(chatId)}
        type={editing ? undefined : "button"}
      >
        <div className="recents-chat-lead flex w-3.5 shrink-0 flex-col items-center">
          <RecentsChatStatusDot isRunning={isRunning} />
        </div>

        <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-5 min-w-0 items-center">
        <div
          className="grid overflow-hidden transition-[grid-template-columns,margin-right] duration-300 ease-[cubic-bezier(0.25,1,0.5,1)] shrink-0"
          style={{
            gridTemplateColumns: chatView === "all" ? "16px" : "0px",
            marginRight: chatView === "all" ? "6px" : "0px",
          }}
        >
          <div
            className={`min-w-0 transition-opacity duration-300 ease-[cubic-bezier(0.25,1,0.5,1)] ${
              chatView === "all" ? "opacity-100" : "opacity-0 pointer-events-none"
            }`}
          >
            {chat === null ? <span aria-hidden="true" className="block size-4" /> : (
              <OwnerAvatar
                name={ownerName}
                imageUrl={ownerImageUrl}
                className="size-4 text-[8px] font-medium shrink-0"
              />
            )}
          </div>
        </div>
        {editing && <ChatOriginBadge compact origin={chat?.origin} />}
        {editing && <ChatParticipants compact participants={chatPeople(chat?.origin)} />}
        {chat !== null && editing ? (
          <input
            ref={renameInputRef}
            autoFocus
            className="flex-1 min-w-0 mr-1 bg-card border border-neutral-300 dark:border-[var(--puffle-border-strong)] rounded-[5px] px-1.5 py-0.5 text-caption text-neutral-900 dark:text-neutral-100 outline-none focus:border-foreground focus:ring-1 focus:ring-foreground shadow-xs"
            onBlur={() => {
              if (editingTitle.trim().length > 0 && editingTitle.trim() !== (chat.title ?? "")) {
                onRenameChat?.(chatId, editingTitle.trim());
              }
              onFinishRename();
            }}
            onChange={(e) => onRenameTitleChange(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onFocus={(e) => e.currentTarget.select()}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                if (editingTitle.trim().length > 0 && editingTitle.trim() !== (chat.title ?? "")) {
                  onRenameChat?.(chatId, editingTitle.trim());
                }
                onFinishRename();
              } else if (e.key === "Escape") {
                onFinishRename();
              }
            }}
            value={editingTitle}
          />
        ) : (
          <TruncatedChatTitle
            title={chatTitle}
            className="agent-label recents-chat-label"
          />
        )}
        </div>
        {!editing && (
          <RecentsChatStatusLine activityAt={chat === null ? null : chatLastActivity(chat)} origin={chat?.origin} status={status} readAuthFailed={readAuthFailed} />
        )}
        </div>
      </ChatControl>
      {/* Right side - Created date or Automation icon / hover menu with smooth transition */}
      {chat !== null && !editing && (
        <div className="recents-chat-meta relative shrink-0 ml-auto flex h-5 items-center justify-end">
          <RecentsChatAttentionDot
            besideActions={!showCreatedDate && !isAutomation}
            menuOpen={isMenuOpen}
            isFailed={isFailed}
            isUnread={isUnread}
            isWaiting={isWaiting === true}
          />
          {showCreatedDate ? (
            <time
              aria-label={`Created on ${formatChatCreatedDate(chat.createdAt)}`}
              className={`text-caption text-neutral-400 dark:text-neutral-500 shrink-0 whitespace-nowrap tabular-nums transition-opacity duration-150 pointer-events-none pr-1 ${
                isMenuOpen ? "opacity-0" : "group-hover/recents-item:opacity-0"
              }`}
              dateTime={chat.createdAt}
            >
              {formatChatCreatedDate(chat.createdAt)}
            </time>
          ) : isAutomation ? (
            <span
              aria-hidden="true"
              className={`flex items-center justify-center text-neutral-400 dark:text-neutral-500 transition-opacity duration-150 pointer-events-none size-5 ${
                isMenuOpen ? "opacity-0" : "group-hover/recents-item:opacity-0"
              }`}
            >
              <AgentAvatarIcon className="size-3.5" />
            </span>
          ) : null}
          <div
            className={`recents-chat-actions transition-opacity duration-150 flex items-center justify-center absolute right-0 size-5 ${
              isMenuOpen ? "opacity-100" : "opacity-0 group-hover/recents-item:opacity-100 focus-within:opacity-100"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <ChatActionsMenu
              archived={chat.archived === true}
              onArchive={onArchiveChat === undefined ? undefined : () => onArchiveChat(chatId, chat.archived !== true)}
              onDelete={onDeleteChat === undefined ? undefined : () => onSelectDelete(chat)}
              onOpenChange={updateMenuOpen}
              onRename={onRenameChat === undefined ? undefined : () => onStartRename(chatId, chat.title ?? "")}
              open={isMenuOpen}
              trigger={
                <button
                  aria-label={`Options for ${chat.title ?? "chat"}`}
                  className={`recents-chat-options size-5 rounded flex items-center justify-center transition-colors cursor-pointer ${
                    isMenuOpen
                      ? "text-neutral-900 dark:text-white bg-tray"
                      : "text-neutral-400 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-white hover:bg-muted"
                  }`}
                  type="button"
                >
                  <EllipsisVerticalIcon className="size-3.5" />
                </button>
              }
            />
          </div>
        </div>
      )}
      {chat === null && !editing && (
        <div className="recents-chat-meta relative shrink-0 ml-auto flex h-5 items-center justify-end">
          <RecentsChatAttentionDot besideActions={false} isFailed={isFailed} isUnread={false} isWaiting={isWaiting === true} />
        </div>
      )}
    </div>
  );
});

interface ChatOwner {
  id: string;
  name: string;
  imageUrl: string | null;
}

// The hover fade in console.css: 22px cleared for the options button plus a 24px fade.
const HOVER_FADE_PX = 46;

/** The Recents scrollbar, drawn so it is the same thin bar in every browser; it drags and pages like a native one. */
function RecentsScrollbar({ listRef }: { listRef: RefObject<HTMLDivElement | null> }) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  // While dragging: the pointer's last position, and where the list would be with no scroll limits.
  const drag = useRef<{ lastY: number; target: number } | null>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (list === null || track === null || thumb === null) return;
    const place = () => {
      const { scrollTop, scrollHeight, clientHeight, offsetTop } = list;
      const overflow = scrollHeight - clientHeight;
      // A data attribute, not `hidden`, so the track never matches [hidden] lookups for parked chats.
      track.toggleAttribute("data-overflow", overflow > 1);
      if (overflow <= 1) return;
      const height = Math.max(24, (clientHeight * clientHeight) / scrollHeight);
      track.style.top = `${offsetTop}px`;
      track.style.height = `${clientHeight}px`;
      thumb.style.height = `${height}px`;
      thumb.style.transform = `translateY(${(scrollTop / overflow) * (clientHeight - height)}px)`;
    };
    place();
    list.addEventListener("scroll", place, { passive: true });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    resize?.observe(list);
    const rows = new MutationObserver(place);
    rows.observe(list, { childList: true, subtree: true });
    // The track sits beside the list, so a wheel over it scrolls the list instead of the page.
    const wheel = (event: WheelEvent) => {
      // Ctrl+wheel and trackpad pinch zoom the page, so the browser keeps them.
      if (event.ctrlKey) return;
      event.preventDefault();
      // deltaMode 1 counts lines and 2 counts pages; 0 is already pixels.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientHeight : 1;
      list.scrollBy({ top: event.deltaY * unit });
    };
    track.addEventListener("wheel", wheel, { passive: false });
    return () => {
      list.removeEventListener("scroll", place);
      track.removeEventListener("wheel", wheel);
      resize?.disconnect();
      rows.disconnect();
    };
  }, [listRef]);

  // Pixels of list scroll per pixel of thumb travel.
  const scrollPerPixel = (list: HTMLDivElement, thumb: HTMLDivElement) =>
    (list.scrollHeight - list.clientHeight) / Math.max(1, list.clientHeight - thumb.offsetHeight);

  return (
    <div
      aria-hidden="true"
      className="recents-scroll-track"
      ref={trackRef}
      onPointerDown={(event) => {
        const list = listRef.current;
        const thumb = thumbRef.current;
        if (list === null || thumb === null || event.button !== 0) return;
        // A press on the track pages toward it, as a native track does.
        const above = event.clientY < thumb.getBoundingClientRect().top;
        list.scrollBy({ top: above ? -list.clientHeight : list.clientHeight });
      }}
    >
      <div
        className="recents-scroll-thumb"
        ref={thumbRef}
        onPointerDown={(event) => {
          const list = listRef.current;
          if (list === null || event.button !== 0) return;
          event.stopPropagation();
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          event.currentTarget.dataset.dragging = "";
          drag.current = { lastY: event.clientY, target: list.scrollTop };
        }}
        onPointerMove={(event) => {
          const list = listRef.current;
          if (list === null || drag.current === null) return;
          // Moves add up past the limits so the thumb stays under the pointer; each uses the current ratio.
          drag.current.target += (event.clientY - drag.current.lastY) * scrollPerPixel(list, event.currentTarget);
          drag.current.lastY = event.clientY;
          list.scrollTop = drag.current.target;
        }}
        onPointerUp={(event) => {
          drag.current = null;
          delete event.currentTarget.dataset.dragging;
        }}
        onPointerCancel={(event) => {
          drag.current = null;
          delete event.currentTarget.dataset.dragging;
        }}
      />
    </div>
  );
}

function TruncatedChatTitle({
  title,
  className = "agent-label"
}: {
  title: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [isTruncated, updateTruncation] = useReducer((_: boolean, truncated: boolean) => truncated, false);

  // Checked on hover, when the fade clears the options button: text reaching it is cut off.
  const checkTruncation = () => {
    const el = ref.current;
    if (el === null || el.clientWidth === 0) return;
    const textWidth = el.firstElementChild?.getBoundingClientRect().width ?? el.scrollWidth;
    updateTruncation(textWidth > el.clientWidth - HOVER_FADE_PX);
  };

  return (
    <Tooltip open={isTruncated ? undefined : false}>
      <TooltipTrigger asChild>
        <span
          ref={ref}
          className={className}
          onMouseEnter={checkTruncation}
        >
          <span className="recents-chat-title" key={title}>{title}</span>
        </span>
      </TooltipTrigger>
      {isTruncated ? (
        <TooltipContent side="right" sideOffset={30} className="text-caption max-w-xs break-words">
          {title}
        </TooltipContent>
      ) : null}
    </Tooltip>
  );
}

export function chatIdOf(chat: ChatSummary): string {
  return chat.conversationKey.replace(/^console:/, "");
}

interface WorkspaceSwitchState {
  open: boolean;
  switching: boolean;
  switchError: string | null;
}

type WorkspaceSwitchAction =
  | { type: "menuChanged"; open: boolean }
  | { type: "switchStarted" }
  | { type: "switchFailed" };

function workspaceSwitchReducer(state: WorkspaceSwitchState, action: WorkspaceSwitchAction): WorkspaceSwitchState {
  switch (action.type) {
    case "menuChanged":
      return state.open === action.open ? state : { ...state, open: action.open };
    case "switchStarted":
      return { ...state, switching: true, switchError: null };
    case "switchFailed":
      return { ...state, switching: false, switchError: "Could not switch workspace. Try again." };
  }
}

/**
 * The wordmark opens the list of workspaces this member belongs to, codex
 * style: the console scopes everything to the active clerk organization, so
 * switching here is switching whose chats, memory and skills the window shows.
 * Picking one reloads, because every pane on screen belongs to the old org.
 */
function WorkspaceSwitcher({ rail = false }: { rail?: boolean }) {
  const { organization } = useIdentityOrganization();
  const { isLoaded, setActive, userMemberships } = useIdentityOrganizationList();
  const [{ open, switching, switchError }, dispatch] = useReducer(workspaceSwitchReducer, {
    open: false, switching: false, switchError: null
  });

  // An org without a logo asks for one once per window: orgs made before
  // logos were fetched at creation get theirs the first time a member opens
  // the console, and Clerk's copy of the org is reloaded so the mark shows.
  const logoAskedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!organization || organization.hasImage || logoAskedFor.current === organization.id) return;
    logoAskedFor.current = organization.id;
    void ensureOrganizationLogo()
      .then((logo) => (logo ? organization.reload() : undefined))
      .catch(() => undefined);
  }, [organization]);

  const memberships = userMemberships?.data ?? [];
  const pick = (organizationId: string) => {
    if (!isLoaded || switching) return;
    if ((organization?.id ?? null) === organizationId) return;
    dispatch({ type: "switchStarted" });
    void setActive({ organization: organizationId })
      .then(() => window.location.assign("/?new=1"))
      .catch(() => {
        dispatch({ type: "switchFailed" });
      });
  };

  return (
    <div className="workspace-switch">
      <DropdownMenu onOpenChange={(open) => dispatch({ type: "menuChanged", open })} open={open}>
      <DropdownMenuTrigger asChild>
      <button
        aria-label={`Workspace: ${organization?.name ?? "puffle"}`}
        className={`workspace-switch-button${open ? " active" : ""}`}
        type="button"
      >
        {/* The workspace wears its own mark and name, codex style: whose
            console this is, said before anything in it. Clerk hands every org
            an image URL, a generated placeholder when nobody uploaded one, so
            the mark shows only when the org has a real logo; otherwise the name
            stands alone. Without an org yet, the product's wordmark stands in. */}
        {organization ? (
          <>
            {(organization.hasImage || rail) && (
              <OwnerAvatar
                ariaLabel={`${organization.name} logo`}
                className="workspace-mark"
                imageUrl={organization.hasImage ? organization.imageUrl : null}
                name={organization.name}
              />
            )}
            <span className="sidebar-brand">{organization.name}</span>
          </>
        ) : (
          <span className="sidebar-brand">puffle</span>
        )}
        <ChevronDownIcon className="workspace-switch-chevron" />
      </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[min(300px,calc(100vw-36px))]">
        {/* The workspace you are in is ticked. Picking another keeps the menu
            open, so a switch that fails says so where it was asked for. */}
        <DropdownMenuRadioGroup value={organization?.id ?? ""}>
          {memberships.map((membership) => (
            <DropdownMenuRadioItem
              disabled={switching}
              key={membership.organization.id}
              onSelect={(event) => {
                event.preventDefault();
                pick(membership.organization.id);
              }}
              value={membership.organization.id}
            >
              <span className="min-w-0 truncate">{membership.organization.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {switchError !== null && <p className="workspace-switch-error" role="alert">{switchError}</p>}
      </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

const SIDEBAR_WIDTH_KEY = "puffle-sidebar-width";
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 480;
const SIDEBAR_KEY_STEP = 16;

function sidebarMaxWidth(): number {
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.round(window.innerWidth * 0.4)));
}

function clampSidebarWidth(width: number): number {
  return Math.round(Math.min(sidebarMaxWidth(), Math.max(SIDEBAR_MIN_WIDTH, width)));
}

function storedSidebarWidth(): number | null {
  try {
    const stored = Number(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

function storeSidebarWidth(width: number | null): void {
  try {
    if (width === null) window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
    else window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    // Storage can be unavailable; the width then lasts for this page only.
  }
}

/**
 * The drag handle on the sidebar's right edge. It sits directly in `.app` and
 * sets that element's `--sidebar-width`, so the main and settings sidebars
 * and the agents list share one width, remembered in this browser. Double-click restores the default.
 */
export function SidebarResizer() {
  const handle = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const chosen = useRef<number | null>(null);
  const [range, setRange] = useState<{ now: number; max: number } | null>(null);

  const appOf = () => handle.current?.parentElement ?? null;
  /** What the handle resizes: the agents list while Agents is open, since the nav is a rail there. */
  const panelRect = () => {
    const app = appOf();
    if (app === null) return null;
    const panel = app.classList.contains("with-agents-column") ? app.querySelector<HTMLElement>(".agents-column") : null;
    return (panel ?? app.querySelector<HTMLElement>(".sidebar"))?.getBoundingClientRect() ?? null;
  };
  const currentWidth = () => panelRect()?.width ?? 0;
  const apply = (width: number | null) => {
    const app = appOf();
    if (app === null) return;
    if (width === null) app.style.removeProperty("--sidebar-width");
    else app.style.setProperty("--sidebar-width", `${width}px`);
    setRange({ now: Math.round(width ?? currentWidth()), max: sidebarMaxWidth() });
  };
  const choose = (width: number | null) => {
    chosen.current = width;
    apply(width === null ? null : clampSidebarWidth(width));
  };

  useLayoutEffect(() => {
    choose(storedSidebarWidth());
    // A narrower window lowers the cap; widening it again restores the chosen width.
    const refit = () => {
      if (!dragging.current) apply(chosen.current === null ? null : clampSidebarWidth(chosen.current));
    };
    window.addEventListener("resize", refit);
    return () => window.removeEventListener("resize", refit);
  }, []);

  const finish = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return;
    dragging.current = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    appOf()?.classList.remove("sidebar-resizing");
    chosen.current = Math.round(currentWidth());
    storeSidebarWidth(chosen.current);
  };

  return (
    <div
      ref={handle}
      className="sidebar-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={range?.max}
      aria-valuenow={range?.now}
      title="Drag to resize, double-click to reset"
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragging.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        appOf()?.classList.add("sidebar-resizing");
      }}
      onPointerMove={(event) => {
        if (!dragging.current) return;
        apply(clampSidebarWidth(event.clientX - (panelRect()?.left ?? 0)));
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onDoubleClick={() => {
        choose(null);
        storeSidebarWidth(null);
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const width = clampSidebarWidth(currentWidth() + (event.key === "ArrowRight" ? SIDEBAR_KEY_STEP : -SIDEBAR_KEY_STEP));
        choose(width);
        storeSidebarWidth(width);
      }}
    />
  );
}
