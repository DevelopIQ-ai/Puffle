"use client"

import * as React from "react"
import { PluginIcon, TriangleAlertIcon } from "@/components/ui/icons"
import { SlackMark, WhatsAppMark } from "../brand-icons"
import { IntegrationLogo } from "../integration-logo"
import { PaneTop } from "@/components/console/pane-header"
import { SearchBar } from "@/components/ui/search-bar"
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu"
import { CardGroup } from "@/components/ui/card-group"
import { AppRow } from "@/components/ui/app-row"
import { CardConnectButton, cardPillClassName, type ConnectChoice } from "./connect-menu"
import { PluginPanel } from "../connection-management"
import { ToolDetailView } from "./tool-detail-view"
import { PluginConnectModal } from "./plugin-connect-modal"
import { requiresNote, SlackMessagingDialog } from "./slack-messaging-dialog"
import { WhatsAppDialog, whatsAppDetail } from "./whatsapp-dialog"
import { cn } from "@/lib/utils"
import { warningText } from "@/components/ui/warning-tone"
import { Notice } from "@/components/ui/notice"
import { ToastProvider } from "@/components/ui/toast-indicator"
import { OFFICIAL_PLUGINS } from "@/lib/official-plugins"
import { pluginConnectionState, pluginSlug, usablePluginConnection } from "@/lib/plugin-connections"
import { selectedPluginItem } from "@/lib/plugin-selection"
import { pluginLocation, pluginPath, type PluginLocation } from "../../../../../agent/lib/console-links"
import { canAddAccount } from "@/lib/connection-policy"
import { ConfirmDialog } from "../confirm-dialog"
import { Modal } from "@/components/ui/modal"
import { PLUGINS_BODY_SKELETON, SkeletonBlocks } from "../page-skeleton"
import { ConnectionResult, ConnectProgress } from "./connection-result"
import { disconnectSlackWorkspace, getWhatsApp, listConnections, removePluginConnection, splitIntegrationChannels, type WhatsAppSummary } from "@/lib/console-api"
import { isDuplicateAccount, takeSameTabConnect, type SameTabConnectResult } from "@/lib/same-tab-connect"
import {
  CATEGORIES,
  POPULAR_INTEGRATIONS,
  LEGACY_INTEGRATIONS,
  type IntegrationItem,
} from "./data"
import {
  getOrganization,
  type ExternalInventory,
  type ExternalConnection,
  type GitHubConnectionSummary,
  type Channel,
  type OrgDirectory,
  type SetupConnectionIntent,
  type ConnectionScope,
} from "@/lib/console-api"


const PLUGIN_VIEW_TABS = [
  { value: "Yours", label: "Yours" },
  { value: "Browse", label: "Browse" },
] as const

// The menu's own "All" would not say all of what, so it names the categories.
const PLUGIN_CATEGORY_OPTIONS = CATEGORIES.map((category) => ({
  value: category,
  label: category === "All" ? "All categories" : category,
}))

/** How many apps a category shows under All before its "View all". */
const APPS_PER_SECTION = 4

/** How many apps not yet connected Yours suggests. */
const SUGGESTED_APPS = 6


/**
 * Apps most teams use every day, which the first-run tip points at after
 * Linear. Slack is not one of them here: onboarding already connects it.
 */
const EVERYDAY_PLUGINS: ReadonlySet<string> = new Set(["Gmail", "Google Drive", "Google Calendar", "Notion", "HubSpot", "Stripe"])

export interface ConnectionsPageProps {
  /** What this workspace's own executor holds, or why it could not be read. */
  external?: ExternalInventory
  github?: GitHubConnectionSummary | null
  slack?: Channel | null
  /** The workspace and its members, when the console already has them. */
  organization?: OrgDirectory | null
  /** What Slack's install callback said after returning to this page. */
  notice?: string | null
  /** Whether this person may change the workspace's rules, rather than only read them. */
  canManage?: boolean
  /** Hands back the rules as executor holds them after one of them is changed. */
  onExternalChanged?: (external: ExternalInventory) => void
  onGitHubChanged?: (github: GitHubConnectionSummary | null) => void
  onSlackChanged?: (slack: Channel) => void
  onStartChat?: (prompt: string) => void
  setupIntent?: SetupConnectionIntent | null
  onSetupIntentHandled?: () => void
  loading?: boolean
  /** Exact owner.name account keys requiring reconnect, grouped by plugin slug. */
  attention?: ReadonlyMap<string, ReadonlySet<string>>
  /** Additional class overrides */
  className?: string
  [key: string]: unknown
}

/** The mark a plugin card wears while an account behind it has to be reconnected. */
const needsAttentionStatus = (
  <span className={cn("inline-flex items-center gap-1.5 text-caption", warningText)}>
    <TriangleAlertIcon aria-hidden className="size-3.5" />
    Needs attention
  </span>
)

export function ConnectionsPage({
  external,
  github,
  slack,
  organization = null,
  notice,
  canManage = true,
  onExternalChanged,
  onGitHubChanged,
  onSlackChanged,
  onStartChat,
  setupIntent = null,
  onSetupIntentHandled,
  loading = false,
  attention,
  className,
}: ConnectionsPageProps) {
  const [fetchedName, setWorkspaceName] = React.useState("your workspace")
  const workspaceName = organization?.name.trim() || fetchedName
  React.useEffect(() => {
    // The console usually has the organization already; only fetch its name when it does not.
    if (organization) return
    let active = true
    getOrganization()
      .then((org) => { if (active && org?.name?.trim()) setWorkspaceName(org.name.trim()) })
      .catch((err) => console.error("Failed to load the organization:", err))
    return () => {
      active = false
    }
  }, [organization])

  const [searchQuery, setSearchQuery] = React.useState("")
  const [activeTab, setActiveTab] = React.useState<"Yours" | "Browse">("Yours")
  const [selectedCategory, setSelectedCategory] = React.useState<(typeof CATEGORIES)[number]>("All")
  const [pendingConnect, setPendingConnect] = React.useState<"personal" | "workspace" | null>(null)
  // A sign-in that left this tab and came back: open its app and say how it went.
  const [connectResult, setConnectResult] = React.useState<SameTabConnectResult | null>(null)
  const [detailKey, setDetailKey] = React.useState(0)
  React.useEffect(() => {
    // Preview workspace bootstrap may replace the loading pane. Leave the
    // callback result in storage until the live account inventory is ready.
    if (loading) return
    const check = () => {
      const result = takeSameTabConnect()
      if (!result) return
      setPendingConnect(null)
      selectPlugin(result.integration)
      setDetailKey((key) => key + 1) // a page restored by Back still shows the old progress window
      if (result.outcome !== "connected") {
        setConnectResult(result)
        return
      }
      // Open the window straight away, then say which it was once the fresh
      // accounts arrive: a new account, or one that was already connected.
      setConnectResult({ ...result, outcome: "checking" })
      void listConnections({ fresh: true })
        .then((next) => {
          onExternalChanged?.(next.external)
          onGitHubChanged?.(next.github)
          const accounts = next.external.status === "ready"
            ? (next.external.integrations.find((entry) => entry.slug === result.integration)?.connections ?? [])
              .filter((connection) => (connection.member === null) === (result.scope === "workspace"))
            : []
          setConnectResult(next.external.status === "ready" && isDuplicateAccount(result, accounts) ? { ...result, outcome: "duplicate" } : result)
        })
        .catch(() => setConnectResult(result))
    }
    check()
    const restored = (event: PageTransitionEvent) => { if (event.persisted) check() }
    window.addEventListener("pageshow", restored)
    return () => window.removeEventListener("pageshow", restored)
    // Consume once after loading; the restore listener covers the Back button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading])
  const [selectedToolId, setSelectedToolId] = React.useState<string | null>(null)
  const [linkedLocation, setLinkedLocation] = React.useState<PluginLocation | null>(null)
  React.useEffect(() => {
    const readLocation = () => {
      const location = pluginLocation(window.location.search)
      setLinkedLocation(location)
      setSelectedToolId(location?.plugin ?? null)
    }
    readLocation()
    window.addEventListener("popstate", readLocation)
    return () => window.removeEventListener("popstate", readLocation)
  }, [])
  const navigatePlugin = (location?: PluginLocation) => {
    const path = pluginPath(location)
    if (`${window.location.pathname}${window.location.search}` !== path) window.history.pushState(null, "", path)
    setLinkedLocation(location ?? null)
    setSelectedToolId(location?.plugin ?? null)
  }
  const selectPlugin = (id: string) => {
    const item = selectedPluginItem(id, connectedItems, attentionItems, popularItems)
    navigatePlugin({ plugin: item?.slug ?? id.replace(/^(pop-|connected-)/, "") })
  }
  /** A plugin asked for before the accounts loaded, opened once they have. */
  const [requestedPlugin, setRequestedPlugin] = React.useState<string | null>(null)
  const [channelError, setChannelError] = React.useState<string | null>(null)
  const [slackOpen, setSlackOpen] = React.useState(false)
  /** The caller's own WhatsApp, shown only on a server with Unipile set up. */
  const [whatsApp, setWhatsApp] = React.useState<WhatsAppSummary | null>(null)
  const [whatsAppOpen, setWhatsAppOpen] = React.useState(false)
  React.useEffect(() => {
    let active = true
    // Also on focus: a scan finished in the Unipile tab, or a failed check, shows up on return.
    const load = () => { getWhatsApp().then((summary) => { if (active) setWhatsApp(summary) }).catch(() => undefined) }
    load()
    window.addEventListener("focus", load)
    return () => { active = false; window.removeEventListener("focus", load) }
  }, [])
  const [slackRemoval, setSlackRemoval] = React.useState<{ id: string; name: string } | null>(null)
  const [disconnectingSlack, setDisconnectingSlack] = React.useState<string | null>(null)
  const [reconnecting, setReconnecting] = React.useState<{ item: IntegrationItem; connection: ExternalConnection } | null>(null)
  const [reconnectError, setReconnectError] = React.useState<string | null>(null)
  const [accountRemoval, setAccountRemoval] = React.useState<{ slug: string; title: string; connection: ExternalConnection } | null>(null)
  const [removingAccount, setRemovingAccount] = React.useState(false)
  const [accountRemovalError, setAccountRemovalError] = React.useState<string | null>(null)
  const disconnectAccount = async () => {
    if (!accountRemoval || removingAccount) return
    setRemovingAccount(true)
    setAccountRemovalError(null)
    const { slug, connection } = accountRemoval
    try {
      const updated = await removePluginConnection(slug, connection.name, connection.owner === "org" ? "org" : "user")
      onExternalChanged?.(updated)
      const verified = await listConnections({ fresh: true })
      if (verified.external.status !== "ready") throw new Error("Could not confirm removal. Refresh and try again.")
      onExternalChanged?.(verified.external)
      onGitHubChanged?.(verified.github)
      if (verified.external.integrations.find((entry) => entry.slug === slug)?.connections.some((entry) => entry.name === connection.name && entry.owner === connection.owner)) {
        throw new Error("Could not confirm removal. Refresh and try again.")
      }
      setAccountRemoval(null)
    } catch (cause) {
      setAccountRemovalError(cause instanceof Error ? cause.message : "Could not disconnect this account.")
    } finally { setRemovingAccount(false) }
  }
  // "Needs reconnecting" lists every saved account that cannot be used, such as
  // a Granola key saved without sign-in, so repair matches the same rule.
  const needsRepair = (slug: string, connection: ExternalConnection) => !usablePluginConnection({ slug }, connection)
  const legacyVercelSignInScope = (item: IntegrationItem): "personal" | "workspace" => {
    const accounts = external?.status === "ready"
      ? external.integrations.find((entry) => entry.slug === (item.slug || item.id))?.connections ?? [] : []
    return accounts.some((connection) => connection.owner === "user") || !canManage ? "personal" : "workspace"
  }
  const reconnectAccount = (item: IntegrationItem) => {
    const slug = item.slug || item.id
    const accounts = external?.status === "ready"
      ? external.integrations.find((entry) => entry.slug === slug)?.connections ?? [] : []
    const connection = accounts.find((entry) => needsRepair(slug, entry) && (entry.owner === "user" || canManage))
    if (slug === "vercel-api") {
      startConnect("pop-vercel", legacyVercelSignInScope(item))
      return
    }
    // Nothing you can repair here: open the app, which explains what is needed.
    if (!connection) { openPlugin(item.id); return }
    setReconnectError(null)
    setReconnecting({ item, connection })
  }
  const attentionChoices = (item: IntegrationItem): ConnectChoice[] => {
    const slug = item.slug || item.id
    const accounts = external?.status === "ready"
      ? external.integrations.find((entry) => entry.slug === slug)?.connections.filter((connection) => connection.owner === "user" || canManage) ?? []
      : []
    const repairable = accounts.filter((connection) => needsRepair(slug, connection))
    // Two accounts can share one display label across scopes, so a duplicated
    // label earns its scope suffix in every choice that names it.
    const labels = accounts.map((connection) => connection.label || connection.name)
    const duplicated = new Set(labels.filter((label, index) => labels.indexOf(label) !== index))
    const connectionLabel = (connection: ExternalConnection) => {
      const base = connection.label || connection.name
      return duplicated.has(base) ? `${base} (${connection.owner === "org" ? "workspace" : "personal"})` : base
    }
    return [
      ...(slug === "vercel-api" ? [...new Set(accounts.map((connection) => connection.owner === "org" ? "workspace" as const : "personal" as const))].map((scope) => ({
        id: `vercel-oauth:${scope}`,
        label: scope === "workspace" ? "Connect workspace with Vercel sign-in" : "Connect with Vercel sign-in",
        name: scope === "workspace" ? "Connect workspace with Vercel sign-in" : "Connect with Vercel sign-in",
        run: () => startConnect("pop-vercel", scope),
      })) : []),
      ...repairable.map((connection) => ({
        id: `reconnect:${connection.owner}:${connection.name}`,
        label: slug === "vercel-api" ? `Renew saved token for ${connectionLabel(connection)}`
          : repairable.length === 1 ? "Reconnect" : `Reconnect ${connectionLabel(connection)}`,
        name: slug === "vercel-api" ? `Renew saved Vercel token for ${connectionLabel(connection)}`
          : `Reconnect ${item.title} ${connectionLabel(connection)}`,
        run: () => { setReconnectError(null); setReconnecting({ item, connection }) },
      })),
      ...accounts.map((connection) => ({
        id: `${connection.owner}:${connection.name}`,
        label: accounts.length === 1 ? "Disconnect" : `Disconnect ${connectionLabel(connection)}`,
        name: `Disconnect ${item.title} ${connectionLabel(connection)}`,
        run: () => { setAccountRemovalError(null); setAccountRemoval({ slug, title: item.title, connection }) },
      })),
    ]
  }

  const [channelState, setChannelState] = React.useState({ slack })

  React.useEffect(() => {
    setChannelState({ slack })
  }, [slack])

  const disconnectNativeSlack = async (workspaceId: string) => {
    if (disconnectingSlack !== null) return
    setDisconnectingSlack(workspaceId)
    setChannelError(null)
    try {
      const refreshed = await disconnectSlackWorkspace(workspaceId)
      // The delete can succeed even if the channel refresh fails. Retain that
      // confirmed removal rather than offering to disconnect the same bot again.
      const remaining = (channelState.slack?.workspaces ?? []).filter((workspace) => workspace.id !== workspaceId)
      const connected = remaining.filter((workspace) => workspace.connected)
      const next = refreshed ?? (channelState.slack ? {
        ...channelState.slack,
        workspaces: remaining,
        configured: connected.length > 0,
        bound: remaining.length > 0,
        detail: connected.length > 0 ? `Installed in ${connected.map((workspace) => workspace.name).join(", ")}.`
          : remaining.length > 0 ? "A Slack workspace is connected but needs reconnecting." : "Not connected. Add Puffle to your Slack workspace.",
      } : null)
      if (next) {
        setChannelState((current) => ({ ...current, slack: next }))
        onSlackChanged?.(next)
      }
      setSlackRemoval(null)
    } catch (error) {
      setChannelError(error instanceof Error ? error.message : "Could not disconnect this Slack workspace.")
    } finally {
      setDisconnectingSlack(null)
    }
  }

  /** An app being connected in the plugin connect window, and the audience it opened on. */
  const [connectTarget, setConnectTarget] = React.useState<{ id: string; scope?: ConnectionScope } | null>(null)
  /** Opens the connect window for an app, on the chosen audience when there is one. */
  const startConnect = (id: string, scope?: ConnectionScope) => setConnectTarget({ id, scope })

  /** A connected card's one way to add an account; the connect window asks who it is for. */
  const connectChoices = (item: IntegrationItem): ConnectChoice[] => {
    const slug = pluginSlug(item)
    const held = external?.status === "ready" ? external.integrations.find((entry) => entry.slug === slug)?.connections ?? [] : []
    const usable = held.filter((connection) => usablePluginConnection({ slug }, connection))
    const hasPersonal = usable.some((connection) => connection.member !== null)
    const hasWorkspace = usable.some((connection) => connection.member === null)
    // Offered only while the plugin's policy still allows another account for someone.
    const canConnect = canAddAccount(slug, "personal", hasPersonal ? 1 : 0)
      || canManage && canAddAccount(slug, "workspace", hasWorkspace ? 1 : 0)
    return canConnect ? [{ label: "Connect another account", run: () => startConnect(item.id) }] : []
  }

  /**
   * The first-run tip points at an everyday app before a developer one, so a
   * new workspace starts with email or Slack rather than a code host.
   */
  const pluginTourAnchor = (title: string) =>
    title === "Linear" ? "plugin-connect-linear" : EVERYDAY_PLUGINS.has(title) ? "plugin-connect-everyday" : "plugin-connect"

  /** The top-right action of an app that is not connected yet. */
  const connectAction = (item: IntegrationItem) =>
    <CardConnectButton label="Connect" icon="connect" name={`Connect ${item.title}`} onSelect={() => startConnect(item.id)} state="disconnected" tourAnchor={pluginTourAnchor(item.title)} tourLabel={item.title} />

  const lastSectionKeyRef = React.useRef(selectedToolId)
  React.useLayoutEffect(() => {
    if (selectedToolId !== lastSectionKeyRef.current) {
      lastSectionKeyRef.current = selectedToolId
      const main = document.querySelector(".main")
      if (main) {
        main.scrollTop = 0
      }
      document.documentElement.scrollTop = 0
      document.body.scrollTop = 0
      window.scrollTo({ top: 0, left: 0, behavior: "instant" })
    }
  }, [selectedToolId])

  React.useEffect(() => {
    if (setupIntent === null || setupIntent === undefined) return
    if (setupIntent === "add-connection") {
      setActiveTab("Browse")
      setSelectedCategory("All")
      setSelectedToolId(null)
    } else if (setupIntent === "slack") {
      setActiveTab("Yours")
      setSelectedCategory("All")
      setSelectedToolId(null)
      setSlackOpen(true)
    } else {
      setRequestedPlugin(setupIntent)
    }
    onSetupIntentHandled?.()
  }, [onSetupIntentHandled, setupIntent])

  // Derive catalog with live connected state from external inventory + github + slack
  const { connectedItems, attentionItems, popularItems } = React.useMemo(() => {
    const held = new Map<string, ExternalConnection[]>()
    if (external && external.status === "ready") {
      for (const integration of external.integrations) {
        held.set(integration.slug, integration.connections)
      }
    }

    const allCatalog = [...POPULAR_INTEGRATIONS, ...LEGACY_INTEGRATIONS].map((tool) => {
      const slug = pluginSlug(tool)
      const isConnected = pluginConnectionState(slug, held.get(slug) ?? [], github?.accounts.length ?? 0) === "connected"

      return { ...tool, connected: isConnected, badges: undefined }
    })

    // Custom servers registered in Executor that aren't in default catalog
    const customItems: IntegrationItem[] = []
    if (external && external.status === "ready") {
      for (const integration of external.integrations) {
        const inCatalog = allCatalog.some((c) => (c.slug || c.id) === integration.slug)
        if (!inCatalog && integration.connections.length > 0) {
          const isConnected = integration.connections.some((connection) => usablePluginConnection(integration, connection))
          customItems.push({
            id: `custom-${integration.slug}`,
            slug: integration.slug,
            title: integration.label || integration.slug,
            description: "Custom MCP Server connection",
            headline: "Custom MCP Server connected to your workspace.",
            category: "Custom",
            connected: isConnected,
            logo: <IntegrationLogo
              name={integration.label || integration.slug}
              address={integration.displayUrl}
            />,
          })
        }
      }
    }

    const connected = [...allCatalog, ...customItems].filter((item) => item.connected)
    const browse = allCatalog.filter((item) => OFFICIAL_PLUGINS.some((plugin) => plugin.slug === item.slug))

    return {
      connectedItems: connected,
      attentionItems: [...allCatalog, ...customItems].filter((item) => !item.connected && (held.get(item.slug || item.id)?.length ?? 0) > 0),
      popularItems: browse,
    }
  }, [external, github])

  // Saved accounts stay out of the catalog, including credentials that need repair.
  const savedSlugs = React.useMemo(() => {
    return new Set([...connectedItems, ...attentionItems].map((i) => i.slug || i.id))
  }, [connectedItems, attentionItems])

  /** Opens a plugin's page once it has an account, and its connect window until then. */
  const openPlugin = (id: string) => {
    const item = selectedPluginItem(id, connectedItems, attentionItems, popularItems)
    if (item && external?.status !== "failed" && !savedSlugs.has(item.slug || item.id)) { startConnect(item.id); return }
    selectPlugin(id)
  }
  const openPluginRef = React.useRef(openPlugin)
  openPluginRef.current = openPlugin
  React.useEffect(() => {
    if (loading || requestedPlugin === null) return
    openPluginRef.current(requestedPlugin)
    setRequestedPlugin(null)
  }, [loading, requestedPlugin])

  const query = searchQuery.trim().toLowerCase()
  const matchesSearch = (title: string, description = "") =>
    title.toLowerCase().includes(query) || description.toLowerCase().includes(query)
  const matchesFilters = (item: IntegrationItem) =>
    matchesSearch(item.title, item.description) && (selectedCategory === "All" || item.category === selectedCategory)

  const filteredAttention = attentionItems.filter(matchesFilters)
  const filteredConnected = connectedItems.filter(matchesFilters)
  const unconnectedItems = popularItems.filter((item) => !savedSlugs.has(item.slug || item.id))
  const filteredBrowse = unconnectedItems.filter(matchesFilters)

  // Find currently selected tool for Detail View
  // The catalog's own name ("Notion"), not the raw one the provider reported.
  const resultName = connectResult
    ? [...POPULAR_INTEGRATIONS, ...LEGACY_INTEGRATIONS].find((item) => pluginSlug(item) === connectResult.integration)?.title ?? connectResult.name
    : ""

  const selectedTool = React.useMemo(() => {
    if (!selectedToolId) return null
    return selectedPluginItem(selectedToolId, connectedItems, attentionItems, popularItems)
  }, [selectedToolId, connectedItems, attentionItems, popularItems])

  // 1. If a tool card was clicked, render the tool's dedicated detail view
  // Removing Puffle from a Slack workspace is confirmed here, from the list or from Slack's own page.
  const slackRemovalDialog = slackRemoval && <ConfirmDialog title={`Disconnect Slack from ${slackRemoval.name}?`} confirmLabel="Disconnect Slack" busy={disconnectingSlack !== null} busyLabel="Disconnecting" onCancel={() => setSlackRemoval(null)} onConfirm={() => void disconnectNativeSlack(slackRemoval.id)}>
    {channelError && <Notice tone="error">{channelError}</Notice>}
    <p>Puffle will stop receiving and sending bot messages in this Slack workspace. Your personal Slack tool connection is unchanged.</p>
  </ConfirmDialog>

  const accountRemovalDialog = accountRemoval && <ConfirmDialog
    title={`Disconnect ${accountRemoval.title}?`} confirmLabel="Disconnect" busy={removingAccount} busyLabel="Disconnecting"
    onCancel={() => setAccountRemoval(null)} onConfirm={() => void disconnectAccount()}>
    {accountRemovalError && <Notice tone="error">{accountRemovalError}</Notice>}
    <p>This removes saved access for {accountRemoval.connection.label || accountRemoval.connection.name} ({accountRemoval.connection.owner === "org" ? "the workspace connection" : "your personal connection"}) from Puffle.</p>
  </ConfirmDialog>

  const reconnectIntegration = reconnecting && external?.status === "ready"
    ? external.integrations.find((entry) => entry.slug === (reconnecting.item.slug || reconnecting.item.id)) : undefined
  const reconnectDialog = reconnecting && reconnectIntegration && <Modal title={reconnecting.item.title} mark={reconnecting.item.logo} brand
    maxWidth="md" smoothHeight bodyClassName="!pb-0" onClose={() => setReconnecting(null)} error={reconnectError} onDismissError={() => setReconnectError(null)}>
    <PluginPanel integration={reconnectIntegration} external={external!} github={github ?? null} canManage={canManage}
      onExternalChanged={(next) => onExternalChanged?.(next)} onGitHubChanged={(next) => onGitHubChanged?.(next)}
      onClose={() => setReconnecting(null)} onError={setReconnectError} initialView="accounts"
      defaultScope={reconnecting.connection.owner === "org" ? "workspace" : "personal"}
      targetConnection={reconnecting.connection} autoStart />
  </Modal>

  const connectTool = connectTarget ? selectedPluginItem(connectTarget.id, connectedItems, attentionItems, popularItems) : null
  const connectDialog = connectTarget && connectTool && external && <PluginConnectModal tool={connectTool} external={external} github={github ?? null}
    canManage={canManage} workspaceName={workspaceName} initialScope={connectTarget.scope}
    onExternalChanged={(next) => onExternalChanged?.(next)} onGitHubChanged={(next) => onGitHubChanged?.(next)}
    onClose={() => setConnectTarget(null)} />

  if (selectedTool) {
    return (
      <ToastProvider>
        <div
          data-slot="connections-page"
          className={cn("content", className)}
        >
          <ToolDetailView
            key={detailKey}
            tool={selectedTool}
            external={external}
            github={github}
            canManage={canManage}
            onExternalChanged={onExternalChanged}
            onGitHubChanged={onGitHubChanged}
            organization={organization}
            startConnect={pendingConnect}
            onStartConnectHandled={() => setPendingConnect(null)}
            needsReconnect={attention?.get(selectedTool.slug || selectedTool.id)}
            linkedLocation={linkedLocation}
            onLocationChange={navigatePlugin}
            loading={loading}
            onBack={() => { navigatePlugin(); setPendingConnect(null) }}
          />
          {slackRemovalDialog}
        {accountRemovalDialog}
        {reconnectDialog}
        {connectDialog}
          {connectResult && (
            <Modal
              title={resultName}
              maxWidth="md"
              onClose={() => setConnectResult(null)}
              primaryAction={connectResult.outcome === "checking" ? undefined
                : connectResult.outcome !== "failed"
                ? { label: "Done", onClick: () => setConnectResult(null) }
                : { label: "Try again", onClick: () => { const scope = connectResult.scope; setConnectResult(null); setPendingConnect(scope) } }}
              secondaryAction={connectResult.outcome !== "failed" ? undefined : { label: "Cancel", onClick: () => setConnectResult(null) }}
            >
              {connectResult.outcome === "checking" ? (
                <ConnectProgress text={`Finishing your ${resultName} connection…`} />
              ) : (
                <ConnectionResult outcome={connectResult.outcome} name={resultName} />
              )}
            </Modal>
          )}
        </div>
      </ToastProvider>
    )
  }

  // 2. The catalog: apps listed by category, two to a row.
  /** A row's one action: repair a saved account, manage a connected app, or connect a new one. */
  const rowAction = (item: IntegrationItem, state: "attention" | "connected" | "available") => {
    if (state === "available") return connectAction(item)
    if (state === "connected") {
      return item.slug === "vercel-api"
        ? <CardConnectButton label="Connect with sign-in" name="Connect with Vercel sign-in"
            choices={attentionChoices(item)} onSelect={() => startConnect("pop-vercel", legacyVercelSignInScope(item))} />
        : <CardConnectButton label="Manage" icon="manage" name={`Manage ${item.title}`} choices={connectChoices(item)} onSelect={() => selectPlugin(item.id)} state="connected" />
    }
    const vercel = item.slug === "vercel-api"
    return <CardConnectButton label={vercel ? "Connect with sign-in" : "Reconnect"}
      icon={vercel ? undefined : "reconnect"}
      name={vercel ? "Connect with Vercel sign-in" : `Reconnect ${item.title}`}
      choices={attentionChoices(item)} onSelect={() => reconnectAccount(item)} />
  }

  const appRow = (item: IntegrationItem, state: "attention" | "connected" | "available") => (
    <AppRow
      key={item.id}
      logo={item.logo}
      title={item.title}
      description={state === "attention" ? "Reconnect or remove saved accounts." : item.description}
      status={state === "attention" || (state === "connected" && attention?.has(item.slug || item.id)) ? needsAttentionStatus : undefined}
      action={rowAction(item, state)}
      onClick={() => openPlugin(item.id)}
      className="cursor-pointer"
    />
  )

  // Browse keeps it whatever the search, since it is the way to add what the catalog lacks.
  const customRow = onStartChat && activeTab === "Browse" && (
    <AppRow
      key="custom-mcp"
      logo={<PluginIcon className="size-5 text-puffle" />}
      title="Add custom MCP"
      description="Ask Puffle to connect a service that is not in the catalog."
      action={<CardConnectButton label="Connect" icon="connect" name="Add custom MCP" onSelect={() => onStartChat("Help me connect a custom integration.")} />}
      onClick={() => onStartChat("Help me connect a custom integration.")}
      className="cursor-pointer"
    />
  )

  // Channels are how people reach Puffle, not apps to browse, so they sit only on Yours, All.
  const slackChannel = channelState.slack
  const channelRow = activeTab === "Yours" && selectedCategory === "All" && slackChannel && matchesSearch("Slack messaging", slackChannel.detail) && (
    <AppRow
      key="slack-messaging"
      logo={<SlackMark />}
      title="Slack messaging"
      description={`${slackChannel.detail}${requiresNote(slackChannel)}`}
      className="cursor-pointer"
      onClick={() => setSlackOpen(true)}
      action={canManage && !slackChannel.configured && slackChannel.connect
        ? <a className={cardPillClassName} data-tour="slack-add" href={slackChannel.connect.href} target="_blank" rel="noopener noreferrer" onClick={(event) => event.stopPropagation()}>
            {slackChannel.connect.label}
          </a>
        : <CardConnectButton label="Details" icon="details" name="Slack messaging details" onSelect={() => setSlackOpen(true)} />}
    />
  )

  // WhatsApp is each member's own link, not a workspace account, so it is its own row.
  const whatsAppLinked = whatsApp?.configured === true && whatsApp.whatsapp.linked
  const whatsAppRow = whatsApp?.configured === true && (selectedCategory === "All" || selectedCategory === "Communication")
    && (activeTab === "Yours" || !whatsAppLinked) && matchesSearch("WhatsApp", whatsAppDetail(whatsApp)) && (
    <AppRow
      key="whatsapp"
      logo={<WhatsAppMark />}
      title="WhatsApp"
      description={whatsAppDetail(whatsApp)}
      {...(whatsApp.unavailable || (whatsApp.whatsapp.linked && !whatsApp.whatsapp.healthy) ? { status: needsAttentionStatus } : {})}
      className="cursor-pointer"
      onClick={() => setWhatsAppOpen(true)}
      action={<CardConnectButton label={whatsAppLinked ? "Details" : "Connect"} icon={whatsAppLinked ? "details" : "connect"} name={whatsAppLinked ? "WhatsApp details" : "Connect WhatsApp"} onSelect={() => setWhatsAppOpen(true)} />}
    />
  )

  type Section = { key: string; title: string; rows: React.ReactNode[]; viewAll?: () => void }
  /** Browse: apps not yet connected, by category, each showing its first few until a search or "View all". */
  const catalogSections: Section[] = CATEGORIES
    .filter((category) => category !== "All" && (selectedCategory === "All" || category === selectedCategory))
    .map((category) => {
      const items = filteredBrowse.filter((item) => item.category === category)
      const capped = selectedCategory === "All" && query === "" && items.length > APPS_PER_SECTION
      const rows = (capped ? items.slice(0, APPS_PER_SECTION) : items).map((item) => appRow(item, "available"))
      return {
        key: category,
        title: category,
        rows: category === "Communication" && whatsAppRow ? [whatsAppRow, ...rows] : rows,
        viewAll: capped ? () => setSelectedCategory(category) : undefined,
      }
    })
  const sections: Section[] = activeTab === "Yours"
    ? [
        { key: "attention", title: "Needs reconnecting", rows: filteredAttention.map((item) => appRow(item, "attention")) },
        { key: "connected", title: "Connected", rows: [...(whatsAppLinked && whatsAppRow ? [whatsAppRow] : []), ...filteredConnected.map((item) => appRow(item, "connected"))] },
        { key: "channels", title: "Channels", rows: channelRow ? [channelRow] : [] },
        { key: "suggested", title: "Suggested", rows: [...(!whatsAppLinked && whatsAppRow ? [whatsAppRow] : []), ...filteredBrowse.slice(0, SUGGESTED_APPS).map((item) => appRow(item, "available"))] },
      ]
    : catalogSections
  const visibleSections = sections.filter((section) => section.rows.length > 0)
  if (customRow) visibleSections.push({ key: "custom", title: "Custom", rows: [customRow] })

  return (
    <ToastProvider>
      <div
        data-slot="connections-page"
        data-testid="plugins-page"
        className={cn("content", className)}
      >
        {/* The pinned top: header, then search, view tabs and category filter. */}
        <PaneTop
          title="Plugins"
          subtitle="Connect your tools and services"
          search={
            <SearchBar
              text="Search"
              aria-label="Search plugins"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          }
          filters={
            <FilterMenu
              groups={[
                filterGroup({ label: "Show", options: PLUGIN_VIEW_TABS, value: activeTab, onValueChange: setActiveTab }),
                filterGroup({ label: "Category", options: PLUGIN_CATEGORY_OPTIONS, value: selectedCategory, onValueChange: setSelectedCategory }),
              ]}
              label="Filter plugins"
            />
          }
        />

        {notice && <p role="status" className="py-2 text-body text-puffle">{notice}</p>}
        {loading && <p role="status" className="sr-only">Loading apps...</p>}
        {!loading && external?.status === "failed" && <Notice className="my-2" tone="error">{external.message} Account status is unavailable. Refresh to try again.</Notice>}
        {!loading && external?.status === "not_configured" && <p role="status" className="py-2 text-body text-puffle-muted">Apps are not set up for this workspace yet. A workspace admin does this once.</p>}
        {channelError && <Notice className="my-2" tone="error">{channelError}</Notice>}
        {/* While the apps load, the page keeps its shape: the same sections, drawn empty. */}
        {loading && <div className="pt-2"><SkeletonBlocks blocks={PLUGINS_BODY_SKELETON} /></div>}

        {slackOpen && channelState.slack && <SlackMessagingDialog slack={channelState.slack} canManage={canManage}
          disconnecting={disconnectingSlack} onClose={() => setSlackOpen(false)}
          onDisconnect={(workspace) => { setChannelError(null); setSlackRemoval({ id: workspace.id, name: workspace.name }) }} />}
        {slackRemovalDialog}
        {accountRemovalDialog}
        {reconnectDialog}
        {connectDialog}
        {whatsAppOpen && whatsApp?.configured && <WhatsAppDialog summary={whatsApp} onChanged={setWhatsApp} onClose={() => setWhatsAppOpen(false)} />}

        {!loading && (
          <div className="flex flex-col gap-7 pt-2 pb-10">
            {visibleSections.length === (customRow ? 1 : 0) && (
              <p className="py-10 text-center text-body text-puffle-muted">
                {activeTab === "Browse" && unconnectedItems.length === 0
                  ? "All available apps are already connected."
                  : `No apps found matching "${searchQuery}"`}
              </p>
            )}
            {visibleSections.map((section) => (
              <CardGroup
                key={section.key}
                variant="ghost"
                title={section.title}
                action={section.viewAll && (
                  <button type="button" className="cursor-pointer text-body text-puffle-muted transition-colors hover:text-puffle" onClick={section.viewAll}>
                    View all
                  </button>
                )}
                headerClassName="mb-1 items-center px-0"
                layout="grid"
                columns={2}
                gap="none"
                // The rows' hover fill reaches past the heading's edge, so their content lines up with it.
                contentClassName="-mx-2.5 w-auto gap-x-4 gap-y-0.5"
              >
                {section.rows}
              </CardGroup>
            ))}
          </div>
        )}
      </div>
    </ToastProvider>
  )
}
