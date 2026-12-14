"use client";

import { cn } from "@/lib/utils";
import { agentEditableBy } from "./agents-column";
import { AutomationRuns } from "./automation-runs";
import { BrowserTaskRecoveryCard } from "./browser-task-recovery";
import { AUTOMATION_DIRECTORY_PATH_ID, pathForAgentSection, pathForAutomation, automationIdForPath } from "@/lib/console-routes";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AgentIcon, BlocksIcon, ChatIcon, PlusIcon, TrashIcon, UsersIcon } from "@/components/ui/icons";
import {
  deleteAgent,
  getWebhookEndpoint,
  listConnections,
  saveAgentDefinition,
  shareAgent,
  type Agent,
  type AgentRun,
  type AgentRunPage,
  type AgentSharing,
  type ModelInfo,
  type OrgMember,
  getAgentModel,
  type AgentAvatarChange,
} from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";
import {
  configText,
  destinationDetailProblem,
  directoryAgentRequest,
  editAutomation,
  scheduleLabel,
  scheduleTriggerLabel,
  type AutomationEditor,
} from "@/lib/automation-editor";
import { AutomationDirectory, directoryPluginName, type DirectoryPicks } from "./automation-directory";
import { keepListedConversation } from "@/lib/agent-conversation";
import { agentErrorMessage } from "@/lib/agent-error-message";
import { ConnectPluginsDialog, type MissingPlugin } from "./connect-plugins-dialog";
import { availableAutomationPluginSlugs } from "@/lib/plugin-connections";
import type { AutomationDirectoryEntry } from "@/lib/automation-directory";
import { AutomationSettings } from "./automation-settings";
import { AgentPageHeading, AgentsTrail, BackToAgents } from "./agent-page";
import { PaneHeader, paneRule } from "./pane-header";
import { AutomationsTable, AutomationsToolbar, type StatusFilter } from "./automations-list/index";
import { AgentConversationPending } from "./agent-conversation-pending";
import { AUTOMATION_CHAT_PROMPT } from "@/lib/agent-authoring-prompt";
import { AutomationFormActions, DangerCard, type AutomationTab } from "./automation-form/index";
import { currentAutomationTab } from "./automation-form/detail-tabs";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FieldLabel, MutedText, SubtitleText } from "@/components/ui/typography";
import { EmptyState } from "@/components/ui/empty-state";
import { ActionButton } from "@/components/ui/action-button";
import { formDangerButtonClass } from "@/components/ui/form-control";
import type { ConnectableService } from "./automation-trigger";
import { InlineNotice } from "@/components/ui/inline-notice";
import { Notice } from "@/components/ui/notice";
import { agentBlocker, dependencyPluginSlug, pluginDisplayName, reconnectFixes } from "@/lib/agent-reconnect";
import { SearchBar } from "@/components/ui/search-bar";
import { useToast } from "@/components/ui/toast-indicator";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/** What each of an agent's own pages is called in its trail. */

export const formatCronToNaturalLanguage = scheduleLabel;
export function getNextCronRun(
  _cron: string | undefined,
  _timezone: string | undefined,
): Date | null {
  return null;
}
export function formatNextRunRelative(date: Date): string {
  return `Scheduled for ${date.toLocaleString()}`;
}
export function formatNextRunTime(date: Date, timezone?: string): string {
  return date.toLocaleString(
    undefined,
    timezone ? { timeZone: timezone } : undefined,
  );
}


/**
 * Starts guided automation authoring in chat. Not shown in the header for
 * now; kept so it can be placed again without rebuilding the prompt.
 */
export function CreateWithPuffleButton({
  onStartChat,
}: {
  onStartChat?: (prompt: string) => void;
}) {
  if (!onStartChat) return null;

  return (
    <ActionButton variant="primary" onClick={() => onStartChat(AUTOMATION_CHAT_PROMPT)}>
      <ChatIcon /> Create with Puffle
    </ActionButton>
  );
}
export function WebhookSecretNotice({
  secret,
  onDismiss,
}: {
  secret: { secret?: string };
  onDismiss: () => void;
}) {
  return (
    <section
      className="ph-mask rounded-lg border border-border p-3"
      data-private="true"
    >
      <p className="text-item-title text-[#3F3F3F] dark:text-foreground">Copy this security code now</p>
      <code className="mt-2 block break-all text-caption">{secret.secret}</code>
      <button
        className="mt-3 text-body underline"
        onClick={onDismiss}
        type="button"
      >
        Done
      </button>
    </section>
  );
}
export function AgentBlockerNotice({ agent, onOpenPlugin }: { agent: Agent; onOpenPlugin?: (slug: string) => void }) {
  const health = agent.health;
  if (!health) return null;
  const blocker = agentBlocker(agent);
  return <Notice className="my-4" title="Run needs attention" tone="warning"
    actions={onOpenPlugin && blocker ? [{ label: "Open plugin", onClick: () => onOpenPlugin(dependencyPluginSlug(blocker.connection)) }] : []}>
    <span className="block">{health.message}</span>
    <span className="block">Failed runs stay in history. Independent work and future enabled triggers can continue.</span>
  </Notice>;
}

export function AgentRecoveryNotice({ agent, onReviewRuns, onDismiss }: { agent: Agent; onReviewRuns?: () => void; onDismiss?: () => void }) {
  const review = agent.health?.reviewRuns ?? 0;
  const missed = agent.health?.missedScheduleCount ?? 0;
  if (agent.health?.blockedAt || (!review && !missed)) return null;
  return <Notice className="my-4" title={review ? "Saved work needs review" : "Missed schedules"} tone="warning"
    actions={onReviewRuns ? [{ label: "Review runs", onClick: onReviewRuns }] : []} onDismiss={onDismiss}>
    {review > 0 && <span className="block">{review} saved {review === 1 ? "event needs" : "events need"} review. Check the current provider state before retrying; these events will not run automatically.</span>}
    {missed > 0 && <span className="block">{missed} scheduled {missed === 1 ? "occurrence was" : "occurrences were"} skipped because an earlier run had not finished. Missed schedules and failed runs will not be repeated.</span>}
  </Notice>;
}

export function AutomationsPane({
  automations,
  loading = false,
  onChanged,
  initialSelectedId = null,
  initialRunsPage,
  selectedId,
  onSelectedChange,
  onStartChat,
  onOpenChat,
  tab: controlledTab,
  onTabChange,
  modelInfo,
  members = [],
  onConnectService,
  onOpenPlugin,
  detail = false,
  conversation,
  onRetryConversation,
  onOpenSettings,
  onOpenAgent,
  onChangeAgentAvatar,
  onCreateAgent,
  topbarSlot,
  listInColumn = false,
  onDirtyChange,
  discardEdits = 0,
}: {
  automations: readonly Agent[];
  loading?: boolean;
  onChanged: (automations: Agent[]) => void;
  onStartChat?: (prompt: string) => void;
  onOpenChat?: (sessionId: string, run?: AgentRun) => void;
  tab?: AutomationTab;
  onTabChange?: (tab: AutomationTab) => void;
  initialSelectedId?: string | null;
  initialRunsPage?: Promise<AgentRunPage>;
  selectedId?: string | null;
  onSelectedChange?: (id: string | null) => void;
  modelInfo?: ModelInfo | null;
  members?: readonly OrgMember[];
  /** Opens a destination service's connection in Plugins. */
  onConnectService?: (service: ConnectableService) => void;
  /** Opens one plugin's page in Plugins, by its slug. */
  onOpenPlugin?: (slug: string) => void;
  /**
   * Shows the selected agent's Activity, Settings or Usage page, each at its
   * own address, rather than its conversation.
   */
  detail?: boolean;
  /** Where the selected agent's conversation stands while the page has none to show. */
  conversation?: "loading" | "none" | "failed";
  onRetryConversation?: () => void;
  /** Opens one of an agent's own pages: the selected agent's, unless another is named. */
  onOpenSettings?: (tab: AutomationTab, agentId?: string) => void;
  /** Opens an agent's conversation, as its row in the agents list does. */
  onOpenAgent?: (agentId: string) => void;
  /** Saves a new colour for an agent the viewer may edit. */
  onChangeAgentAvatar?: (agentId: string, change: AgentAvatarChange) => void;
  /** Opens the New agent chat, with a request waiting in its composer. */
  onCreateAgent?: (request: string) => void;
  /**
   * The top bar's heading, where a page inside Agents puts its trail. Null
   * while the shell has not mounted it yet; left out, the page opens on the
   * trail itself.
   */
  topbarSlot?: HTMLElement | null;
  /** The agents are listed in the column beside the page, so the page draws no list of its own. */
  listInColumn?: boolean;
  /** Whether the open agent's settings have changes that are not saved yet. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Goes up each time the person confirms discarding their unsaved settings. */
  discardEdits?: number;
}) {
  const { showToast } = useToast();
  const [localSelected, setLocalSelected] = useState<string | null>(
    initialSelectedId,
  );
  const activeId = selectedId === undefined ? localSelected : selectedId;
  const selected = automations.find((item) => item.agentId === activeId);
  /** A new agent is a request to Puffle in chat, which asks what it needs and creates it. */
  const creating = activeId === "new";
  const modelAgentId = activeId && activeId !== AUTOMATION_DIRECTORY_PATH_ID ? activeId : null;
  // Starts from the model last read for this agent, so switching agents does not blank the label.
  const [agentModelInfo, setAgentModelInfo] = useState<{ id: string | null; info: ModelInfo } | null>(() => {
    const held = modelAgentId === null ? undefined : peekQuery<ModelInfo | null>(["model", "agent", modelAgentId]);
    return held ? { id: modelAgentId, info: held } : null;
  });
  useEffect(() => {
    if (modelAgentId === null) return;
    let current = true;
    const held = peekQuery<ModelInfo | null>(["model", "agent", modelAgentId]);
    if (held) setAgentModelInfo({ id: modelAgentId, info: held });
    void getAgentModel(modelAgentId).then(info => {
      if (current && info) setAgentModelInfo({ id: modelAgentId, info });
    }).catch(() => undefined);
    return () => { current = false; };
  }, [modelAgentId, modelInfo]);
  const browsing = activeId === AUTOMATION_DIRECTORY_PATH_ID;
  const [localTab, setLocalTab] = useState<AutomationTab>(currentAutomationTab);
  const tab = controlledTab ?? localTab;
  const setTab = (next: AutomationTab) => { setLocalTab(next); onTabChange?.(next); };
  const initialRunsDismissed = useRef(false);
  const [runsRevision, setRunsRevision] = useState(0);
  const refreshRuns = () => {
    initialRunsDismissed.current = true;
    setRunsRevision(value => value + 1);
  };
  useEffect(() => {
    if (activeId !== initialSelectedId || tab === "settings") initialRunsDismissed.current = true;
  }, [activeId, initialSelectedId, tab]);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [creator, setCreator] = useState("");
  const [editor, setEditor] = useState<AutomationEditor | null>(null);
  const [emailAccountRequirement, setEmailAccountRequirement] = useState<{ id: string | null; required: boolean } | null>(null);
  const emailAccountRequiredChanged = useCallback((required: boolean) => {
    setEmailAccountRequirement({ id: activeId, required });
  }, [activeId]);
  const [baseline, setBaseline] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [deleting, setDeleting] = useState(false);
  /** A sharing change is on its way to the server. */
  const [sharingBusy, setSharingBusy] = useState(false);
  /** The plugin slugs this workspace can use, or null until they are read. */
  const [connected, setConnected] = useState<ReadonlySet<string> | null>(null);
  const connectedRead = useRef<Promise<ReadonlySet<string> | null> | null>(null);
  const [needsPlugins, setNeedsPlugins] = useState<{ name: string; plugins: MissingPlugin[] } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<{
    id: string | null;
  } | null>(null);
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const [webhookSigningRequired, setWebhookSigningRequired] = useState<boolean | null>(null);
  const latest = useRef(automations);
  latest.current = automations;
  /**
   * The list with one change applied. The ref is written as well as handed up,
   * because two saves can land before React renders again, and the second must
   * build on the first rather than on the list as it was before both.
   */
  const applyToList = (change: (items: readonly Agent[]) => Agent[]) => {
    const next = change(latest.current);
    latest.current = next;
    onChanged(next);
  };
  const active = useRef(activeId);
  active.current = activeId;
  const dirty = editor !== null && JSON.stringify(editor) !== baseline;
  const select = (id: string | null, nextTab: AutomationTab = "runs") => {
    window.history.pushState(window.history.state, "", pathForAutomation(id));
    setTab(nextTab);
    setLocalSelected(id);
    onSelectedChange?.(id);
    setError(null);
    setSaved(false);
  };
  const navigate = (id: string | null) => {
    if (dirty) setPendingSelection({ id });
    else select(id);
  };
  /**
   * An automation from the directory only works once the plugins it reads and
   * writes are connected, so adding one says which are missing before the chat
   * that creates it starts. A picked source counts too, when Puffle ships a
   * plugin for it.
   */
  const addFromDirectory = async (entry: AutomationDirectoryEntry, picks: DirectoryPicks) => {
    const usable = connected ?? (await readConnected());
    // A read that did not land is not permission to skip the check. The failed
    // read is not kept, so clicking Add again asks the plugins page afresh.
    if (usable === null) {
      showToast("Could not check which apps are connected. Try again.", "error");
      return;
    }
    const picked = (entry.choices ?? []).flatMap((choice) => {
      const option =
        choice.options.find((each) => each.label === picks[choice.label]) ?? choice.options[0];
      return option?.plugin ? [option.plugin] : [];
    });
    const absent = [...new Set([...entry.plugins, ...picked])]
      .filter((slug) => !usable.has(slug))
      .map((slug) => ({ slug, name: directoryPluginName(slug) }));
    if (absent.length > 0) {
      setNeedsPlugins({ name: entry.name, plugins: absent });
      return;
    }
    const request = directoryAgentRequest(entry, picks);
    if (onCreateAgent) onCreateAgent(request);
    else onStartChat?.(`${AUTOMATION_CHAT_PROMPT}${request}`);
  };
  useEffect(() => {
    const next = selected ? editAutomation(selected) : null;
    setEditor(next);
    setBaseline(JSON.stringify(next));
    setSaved(false);
    setError(null);
    // Polling refreshed definitions must not replace unsaved edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, Boolean(selected), discardEdits]);
  // A rename from the agents list shows here too and keeps other unsaved
  // edits, unless the name itself has an unsaved edit on this page.
  const selectedName = selected?.name;
  useEffect(() => {
    if (selectedName === undefined) return;
    const base = JSON.parse(baseline || "null") as AutomationEditor | null;
    if (editor === null || base === null || editor.agentId !== activeId || base.agentId !== activeId) return;
    if (editor.name === selectedName || editor.name !== base.name) return;
    setEditor({ ...editor, name: selectedName });
    setBaseline(JSON.stringify({ ...base, name: selectedName }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedName]);
  /**
   * The plugin slugs this workspace can use, or null when the read did not
   * land. The read starts with the directory and is awaited by an add, so
   * clicking before it lands still gets an answer rather than the benefit of
   * the doubt.
   */
  const readConnected = useCallback(() => {
    connectedRead.current ??= listConnections()
      .then(({ external, github }) => {
        const slugs = external.status === "ready"
          ? [...availableAutomationPluginSlugs(external.integrations)]
          : [];
        // Legacy GitHub installations are not listed as integration connections.
        if (github && github.accounts.length > 0) slugs.push("github");
        return new Set(slugs) as ReadonlySet<string>;
      })
      .catch(() => {
        // A read that failed is not the answer "nothing is connected", and it
        // must not become one: the next add asks again instead of standing in
        // the way of every card.
        connectedRead.current = null;
        return null;
      });
    return connectedRead.current;
  }, []);
  useEffect(() => {
    if (!browsing || connected !== null) return;
    let live = true;
    void readConnected().then((slugs) => {
      if (live && slugs !== null) setConnected(slugs);
    });
    return () => {
      live = false;
    };
  }, [browsing, connected, readConnected]);
  useEffect(() => {
    // The shell restores its own page from the address; handing it this
    // pane's default tab would turn an agent's own page into Activity.
    const sync = () => {
      setLocalTab(currentAutomationTab());
      const id = automationIdForPath(window.location.pathname);
      if (selectedId === undefined && id !== undefined) setLocalSelected(id);
    };
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [selectedId]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    setWebhookUrl(null);
    setWebhookSigningRequired(null);
    if (!selected || selected.trigger.type !== "webhook") return;
    let live = true;
    void getWebhookEndpoint(selected.agentId)
      .then((endpoint) => {
        if (live && endpoint) {
          setWebhookUrl(
            `${window.location.origin}/eve/v1/automations/webhooks/${endpoint.publicRouteId}`,
          );
          setWebhookSigningRequired(endpoint.signingRequired);
        }
      })
      .catch(() => {
        if (live)
          setError("This agent's link could not be loaded. Reload to try again.");
      });
    return () => {
      live = false;
    };
  }, [selected?.agentId, selected?.updatedAt, selected?.trigger.type]);
  const changeTab = (next: AutomationTab) => {
    setTab(next);
    if (!selected) return;
    const path = pathForAgentSection(selected.agentId, next);
    if (window.location.pathname !== path) window.history.pushState(window.history.state, "", path);
  };
  /**
   * What still has to be filled in, in the words of the form. The browser's own
   * bubble is turned off, so these are said in the form's error line instead.
   */
  const missingDetail = (value: AutomationEditor): string | null => {
    if (!value.name.trim()) return "Give this agent a name.";
    if (!value.trigger.type) return "Choose a trigger before creating this agent.";
    for (const [index, destination] of value.destinations.entries()) {
      const problem = destinationDetailProblem(destination, index,
        emailAccountRequirement?.id === activeId && emailAccountRequirement.required === true);
      if (problem) return problem;
    }
    return null;
  };
  const save = async () => {
    if (!editor || saving) return;
    if (!editableAutomation(selected)) return;
    const missing = missingDetail(editor);
    if (missing) {
      setError(missing);
      return;
    }
    const id = activeId;
    setSaving(true);
    setError(null);
    try {
      const result = keepCreator(await saveAgentDefinition(editor), selected);
      applyToList((items) => [
        ...items.filter((item) => item.agentId !== result.agentId),
        result,
      ]);
      if (active.current === id) {
        const next = editAutomation(result);
        setEditor(next);
        setBaseline(JSON.stringify(next));
        setSaved(true);
        showToast("Agent saved");
      }
    } catch (cause) {
      if (active.current === id)
        setError(agentErrorMessage(cause, "Agent could not be saved. Your changes are still here."));
    } finally {
      setSaving(false);
    }
  };
  /**
   * Replaces who beyond the owner may edit the selected automation. Only the
   * owner reaches this: editors and readers never see the panel that calls it.
   */
  const updateSharing = async (sharing: AgentSharing) => {
    if (!selected || sharingBusy || !ownsAutomation(selected)) return;
    setSharingBusy(true);
    setError(null);
    try {
      const result = keepCreator(await shareAgent(selected.agentId, sharing), selected);
      applyToList((items) =>
        items.map((item) => (item.agentId === result.agentId ? result : item)),
      );
    } catch (cause) {
      setError(agentErrorMessage(cause, "Sharing could not be updated. Try again."));
    } finally {
      setSharingBusy(false);
    }
  };
  const remove = async () => {
    if (!selected || deleting || !ownsAutomation(selected)) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteAgent(selected.agentId);
      applyToList((items) =>
        items.filter((item) => item.agentId !== selected.agentId),
      );
      setConfirmDelete(false);
      select(null);
    } catch {
      setError("Agent could not be deleted. Try again.");
    } finally {
      setDeleting(false);
    }
  };
  const creatorName = (id: string) =>
    members.find(
      (member) => `clerk:${member.userId}` === id || member.userId === id,
    )?.name ?? "Workspace member";
  const creatorImage = (id: string) =>
    members.find(
      (member) => `clerk:${member.userId}` === id || member.userId === id,
    )?.imageUrl ?? null;
  /**
   * Whether the signed-in member owns this automation, as far as the pane can
   * tell. Only a proven teammate goes read-only: when the caller or the
   * creator is unknown the controls stay offered, and the server's own check
   * decides whether a change is allowed.
   */
  const currentMember = members.find((member) => member.you);
  const ownsAutomation = (automation: Agent | undefined | null): boolean => {
    const creatorId = automation?.creatorId;
    if (creatorId === undefined || currentMember === undefined) return true;
    return creatorId === currentMember.userId || creatorId === `clerk:${currentMember.userId}`;
  };
  /**
   * A save answer does not have to repeat who owns the automation; ownership
   * never changes through a save, so a missing `creatorId` keeps the one the
   * list already knows, or the caller's own when it just created the row.
   */
  /**
   * Whether the signed-in member may save this automation: its owner always
   * can, and a teammate can once the owner shares it with them or with the
   * whole workspace. Deleting stays with the owner either way. Rows without
   * sharing data stay owner-only, and the server's own check decides the rest.
   */
  const editableAutomation = (automation: Agent | undefined | null): boolean => agentEditableBy(automation, currentMember);
  const settingsDisabled = saving || deleting || sharingBusy || !editableAutomation(selected);
  // A save answer does not repeat the agent's conversation either, which only
  // the list carries, so the one the list knows is kept.
  const keepCreator = (
    result: Agent,
    previous: Agent | undefined | null,
  ): Agent => ({
    ...keepListedConversation(result, previous),
    creatorId: result.creatorId ?? previous?.creatorId ?? (currentMember ? `clerk:${currentMember.userId}` : undefined),
  });
  const creators = [
    ...new Set(
      automations
        .map((item) => item.creatorId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const visible = useMemo(
    () =>
      automations
        .filter(
          (item) =>
            [item.name, item.description, item.legacyName].some(value => value?.toLowerCase().includes(search.toLowerCase())) &&
            (filter === "all" || (filter === "needs_attention" ? item.health?.status === "needs_attention"
              : filter === "enabled" ? item.enabled && item.health?.status !== "needs_attention" : !item.enabled)) &&
            (!creator || item.creatorId === creator),
        )
        // What is running comes first. Sorting is stable, so within the on and
        // the off the order they arrived in is kept.
        .sort((a, b) => Number(b.enabled) - Number(a.enabled)),
    [automations, search, filter, creator],
  );
  /**
   * What stops the selected agent and how to fix it. Shown on its own pages
   * and above its conversation's place on the page, so a fix is never a page
   * away. Review runs opens its Activity.
   */
  const notices = selected && (
    <>
      {ownsAutomation(selected) && <BrowserTaskRecoveryCard key={selected.agentId} agent={selected}
        onHealthChange={fresh => applyToList(items => items.map(item =>
          item.agentId === fresh.agentId && item.updatedAt === fresh.updatedAt ? { ...item, health: fresh.health } : item))}
        onHelp={onStartChat ? () => onStartChat(
          `Help me restore website access for ${selected.name} (agent ${selected.agentId}). Check its failed run and existing browser profile. Do not repeat uncertain actions. Continue with browser recovery once access is verified.`
        ) : undefined} />}
      {selected.health?.blockedAt && !(selected.health.browserSession && ownsAutomation(selected) && selected.health.dependencies.length === 0) && (
        <AgentBlockerNotice agent={selected} onOpenPlugin={onOpenPlugin} />
      )}
      <AgentRecoveryNotice agent={selected} onReviewRuns={() => {
        refreshRuns();
        if (detail || !onOpenSettings) changeTab("runs");
        else onOpenSettings("runs");
      }} />
    </>
  );
  /**
   * An agent's own page before its conversation is on screen. It stands in for
   * that conversation, so the shell names it in the chat's top bar, with the
   * trail and Settings there, and the page draws neither itself.
   */
  const conversationPage = !detail && !creating && !browsing && selected !== undefined;
  /** The agents list stands beside the directory once there are agents, with its own New agent. */
  const directoryBesideList = listInColumn && automations.length > 0;
  const trail = !activeId || conversationPage ? null : detail && selected ? (
    <AgentPageHeading
      agent={selected}
      backOnPhoneOnly={listInColumn}
      members={members}
      onBack={() => navigate(null)}
      onOpenChat={onOpenAgent === undefined ? undefined : () => onOpenAgent(selected.agentId)}
      onChangeAvatar={onChangeAgentAvatar !== undefined && editableAutomation(selected) ? (change) => onChangeAgentAvatar(selected.agentId, change) : undefined}
      page={tab}
    />
  ) : browsing && directoryBesideList ? (
    <span className="topbar-heading flex min-w-0 items-center gap-2.5">
      <BackToAgents onBack={() => navigate(null)} phoneOnly />
      <span className="topbar-title">Agents directory</span>
    </span>
  ) : (
    <AgentsTrail
      steps={[
        { label: "Agents", onClick: () => navigate(null) },
        { label: browsing ? "Agents directory" : creating ? "New agent" : (selected?.name ?? "Agent") },
      ]}
    />
  );
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  return (
    // Laid out like every other console page: the column holds it, the main
    // column scrolls it, and the layout's own padding surrounds it.
    <div className="automations-pane content flex w-full flex-col text-foreground" data-testid="agents-page">
      {/* The list, its runs and its usage take the whole column; only the form
          keeps a reading width, which it sets on itself. */}
      <div className="flex w-full flex-col">
        {/* The list has no trail, so its heading starts where every other
            page's does. The pages inside it name themselves in the top bar, as
            an agent's conversation does, so every page's heading starts in the
            same place. The trail is drawn here so going back still asks about
            unsaved changes. */}
        {trail !== null && (topbarSlot === undefined
          ? <div className="mb-2 flex min-w-0 items-center gap-3">{trail}</div>
          : topbarSlot !== null && createPortal(trail, topbarSlot))}
        {browsing ? (
          // The top bar names the directory, so the page opens on what it is for.
          <div className="mb-3 flex items-center justify-between gap-3">
            <SubtitleText>Agents Puffle ships ready made. Add one, tell it where to send its work, and create it.</SubtitleText>
            {!directoryBesideList && (
              <ActionButton variant="primary" onClick={() => navigate("new")}>
                <PlusIcon /> New agent
              </ActionButton>
            )}
          </div>
        ) : activeId || listInColumn ? null : (
          <div className={cn(paneRule, "[&_.pane-head]:!mb-3")}>
          <PaneHeader
            action={
              <div className="flex shrink-0 items-center gap-2">
                <ActionButton
                  variant="outline"
                  onClick={() => navigate(AUTOMATION_DIRECTORY_PATH_ID)}
                >
                  <BlocksIcon /> Directory
                </ActionButton>
                <ActionButton data-tour="automations-new" variant="primary" onClick={() => navigate("new")}>
                  <PlusIcon /> New agent
                </ActionButton>
              </div>
            }
            subtitle="Run work on demand, on a schedule, or from a trigger link."
            title="Agents"
          />
          </div>
        )}
        {browsing ? (
          <AutomationDirectory onAdd={(entry, picks) => void addFromDirectory(entry, picks)} />
        ) : !activeId && listInColumn ? null : !activeId ? (
          <section
            aria-label="Agents"
            className="flex-1"
          >
            <AutomationsToolbar
              className={cn(paneRule, "!mb-1.5 py-2")}
              creator={creator}
              creatorName={creatorName}
              creators={creators}
              filter={filter}
              onCreatorChange={setCreator}
              onFilterChange={setFilter}
              onSearchChange={setSearch}
              search={search}
            />
            {loading ? (
              <AutomationsTable automations={[]} creatorName={creatorName} loading onOpen={navigate} />
            ) : visible.length === 0 ? (
              <EmptyState
                action={
                  automations.length ? undefined : (
                    <ActionButton
                      variant="outline"
                      onClick={() => navigate(AUTOMATION_DIRECTORY_PATH_ID)}
                    >
                      <BlocksIcon /> Browse the directory
                    </ActionButton>
                  )
                }
                description={
                  automations.length
                    ? "Try a different search or filter."
                    : "Start from one Puffle already wrote."
                }
                icon={<AgentIcon />}
                title={automations.length ? "No matching agents" : "No agents yet"}
              />
            ) : (
              <AutomationsTable
                automations={visible}
                creatorImage={creatorImage}
                creatorName={creatorName}
                onOpen={navigate}
                // Only a shell that can open an agent's pages offers them in the menu.
                onOpenSection={onOpenSettings && ((agentId, tab) => onOpenSettings(tab, agentId))}
              />
            )}
          </section>
        ) : creating ? (
          // The shell opens the New agent chat in this page's place.
          null
        ) : !detail && selected ? (
          <>
          {notices}
          <AgentConversationPending
            agent={selected}
            onOpenChat={onOpenChat}
            canRun={selected.creatorId !== undefined && currentMember !== undefined && ownsAutomation(selected)}
            conversation={conversation ?? "loading"}
            onChanged={(saved) => {
              applyToList((items) => items.map((item) => item.agentId === saved.agentId ? saved : item));
              // The form saves enabled too, so it takes the new state and keeps any other edits.
              setEditor((current) => current?.agentId === saved.agentId ? { ...current, enabled: saved.enabled } : current);
              setBaseline((current) => {
                const base = JSON.parse(current || "null") as AutomationEditor | null;
                return base?.agentId === saved.agentId ? JSON.stringify({ ...base, enabled: saved.enabled }) : current;
              });
            }}
            onOpenSettings={onOpenSettings}
            onRetry={onRetryConversation}
          />
          </>
        ) : (
          <>
          {/* The main column scrolls this, so nothing here adds a scrollbar. */}
          <div className="flex-1">
            {tab !== "runs" && notices}
            {!selected ? (
              <MutedText className="p-8">
                {loading
                  ? "Loading agent..."
                  : "This agent is unavailable or has been deleted."}
              </MutedText>
            ) : tab === "settings" ? (
              editor && (
                <form
                  className="mx-auto flex w-full max-w-[760px] flex-col gap-8 pb-12 pt-6"
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save();
                  }}
                >
                  {/* `disabled` covers native controls, but the dropdown
                      triggers open on pointerdown before any click, so the
                      event is stopped at the boundary as well. */}
                  <fieldset
                    className="contents"
                    disabled={settingsDisabled}
                    onPointerDownCapture={settingsDisabled ? (event) => event.stopPropagation() : undefined}
                  >
                    {!editableAutomation(selected) && (
                      <InlineNotice icon={<UsersIcon />}>
                        Only {creatorName(selected.creatorId ?? "")} and the teammates they share it with can change this agent.
                      </InlineNotice>
                    )}
                    <AutomationSettings
                      key={activeId}
                      value={editor}
                      onChange={(value) => {
                        setEditor(value);
                        setSaved(false);
                      }}
                      creating={false}
                      allowPersonalEmailAccounts={selected?.creatorId === undefined || currentMember === undefined ? null : ownsAutomation(selected)}
                      onEmailAccountRequiredChange={emailAccountRequiredChanged}
                      modelInfo={agentModelInfo?.id === activeId ? agentModelInfo.info : null}
                      modelLabels={modelInfo?.options}
                      onConnectService={onConnectService}
                      webhookUrl={webhookUrl}
                      webhookSigning={selected && webhookSigningRequired !== null
                        ? { agentId: selected.agentId, signingRequired: webhookSigningRequired, onChanged: (required) => {
                          if (active.current === selected.agentId) setWebhookSigningRequired(required);
                        } }
                        : null}
                    />
                    {error && <Notice tone="error">{error}</Notice>}
                    {editableAutomation(selected) && (
                      <AutomationFormActions
                        canSave={!saving && dirty}
                        creating={false}
                        onCancel={() => {
                          const next = editAutomation(selected);
                          setEditor(next);
                          setBaseline(JSON.stringify(next));
                        }}
                        saved={saved}
                        saving={saving}
                      />
                    )}
                    {ownsAutomation(selected) && (
                      <section className="flex flex-col gap-2.5 rounded-[10px] border border-[#EAEAEA] bg-card p-3.5 dark:border-border">
                        <div>
                          <FieldLabel>Share with teammates</FieldLabel>
                          <MutedText className="mt-0.5">
                            Teammates you share with can edit, save, and toggle this agent. Only you can delete it or change sharing.
                          </MutedText>
                        </div>
                        <label className="flex cursor-pointer items-center gap-2 text-body">
                          <input
                            checked={selected.sharing?.orgWide === true}
                            className="size-3.5 accent-foreground"
                            disabled={sharingBusy}
                            onChange={(event) =>
                              void updateSharing({ editors: selected.sharing?.editors ?? [], orgWide: event.target.checked })
                            }
                            type="checkbox"
                          />
                          Everyone in the workspace
                        </label>
                        {selected.sharing?.orgWide !== true &&
                          members
                            .filter((member) => !member.you)
                            .map((member) => (
                              <label
                                className="flex cursor-pointer items-center gap-2 text-body"
                                key={member.userId}
                              >
                                <input
                                  checked={selected.sharing?.editors.includes(member.userId) === true}
                                  className="size-3.5 accent-foreground"
                                  disabled={sharingBusy}
                                  onChange={(event) => {
                                    const editors = new Set(selected.sharing?.editors ?? []);
                                    if (event.target.checked) editors.add(member.userId);
                                    else editors.delete(member.userId);
                                    void updateSharing({ editors: [...editors], orgWide: false });
                                  }}
                                  type="checkbox"
                                />
                                {member.name}
                              </label>
                            ))}
                      </section>
                    )}
                    {ownsAutomation(selected) && (
                      <DangerCard
                        action={
                          <button
                            className={formDangerButtonClass}
                            onClick={() => setConfirmDelete(true)}
                            type="button"
                          >
                            <TrashIcon className="size-3" /> Delete agent
                          </button>
                        }
                        description="Stop future runs and remove this agent."
                        title="Delete agent"
                      />
                    )}
                  </fieldset>
                </form>
              )
            ) : (
              selected && (
                <AutomationRuns
                  key={selected.agentId}
                  automation={selected}
                  refreshKey={runsRevision}
                  initialRunsPage={!initialRunsDismissed.current && activeId === initialSelectedId ? initialRunsPage : undefined}
                  usage={tab === "usage"}
                  onOpenChat={onOpenChat}
                />
              )
            )}
          </div>
        </>
      )}
      </div>
      <ConnectPluginsDialog
        automationName={needsPlugins?.name ?? ""}
        onClose={() => setNeedsPlugins(null)}
        onConnect={onOpenPlugin}
        plugins={needsPlugins?.plugins ?? []}
      />
      <ConfirmDialog
        busy={deleting}
        confirmLabel={deleting ? "Deleting..." : "Delete"}
        description={`Delete ${selected?.name ?? "this agent"}? Future runs will stop. This cannot be undone.`}
        error={error}
        onConfirm={() => void remove()}
        onOpenChange={(open) => {
          if (!deleting) setConfirmDelete(open);
        }}
        open={confirmDelete}
        title="Delete agent?"
        tone="danger"
      />
      <ConfirmDialog
        cancelLabel="Keep editing"
        confirmLabel="Discard changes"
        description="Your changes have not been saved."
        onConfirm={() => {
          if (pendingSelection) select(pendingSelection.id);
          setPendingSelection(null);
        }}
        onOpenChange={(open) => {
          if (!open) setPendingSelection(null);
        }}
        open={pendingSelection !== null}
        title="Discard unsaved changes?"
      />
    </div>
  );
}
