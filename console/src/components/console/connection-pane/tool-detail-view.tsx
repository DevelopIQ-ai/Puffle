"use client"

import * as React from "react"
import { ArrowLeftIcon, ChevronDownIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import type { PluginLocation } from "../../../../../agent/lib/console-links"
import { CardGroup } from "@/components/ui/card-group"
import { PageTitle, SubtitleText } from "@/components/ui/typography"
import {
  DropdownMenu, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { MemberStatusRow, type MemberStatusAction } from "./member-status-row"
import { ConnectMenuContent, type ConnectChoice } from "./connect-menu"
import { PluginConnectModal } from "./plugin-connect-modal"
import { Modal } from "@/components/ui/modal"
import { ConfirmDialog } from "../confirm-dialog"
import { PluginPanel, PluginPermissions, ManageAccessDialog, accountName } from "../connection-management"
import { googleAccountService, providerAccountLabel } from "../../../../../agent/lib/connection-account-label"
import type { IntegrationItem } from "./data"
import { accountOwner, pluginSlug, usablePluginConnection } from "@/lib/plugin-connections"
import { githubAccountConnections, githubAccountFor } from "@/lib/github-connection"
import { allowsAudience, canAddAccount } from "@/lib/connection-policy"
import { ConnectionTokenGuidance } from "../connection-setup-note"
import { Notice } from "@/components/ui/notice"
import { SkeletonBlocks, type SkeletonBlock } from "../page-skeleton"
import {
  getOrganization, listConnections, removePluginConnection,
  type ConnectionScope, type ExternalConnection, type ExternalInventory,
  type GitHubConnectionSummary, type OrgDirectory,
} from "@/lib/console-api"

/** Row actions in the Connections list, the same outlined button the setup checklist uses. */
const connectionRowButtonClassName =
  "inline-flex h-[34px] min-w-[76px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[var(--puffle-radius-md)] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] px-3.5 text-action leading-none text-puffle shadow-[0_1px_1px_rgba(0,0,0,0.03)] transition-colors hover:border-[var(--puffle-border-strong)] hover:bg-[var(--puffle-page)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--puffle-border-strong)] disabled:pointer-events-none disabled:opacity-60"

type ConnectAction = {
  /** What the control says. */
  label: string
  /** The accessible name, when the label alone would be unclear. */
  name?: string
  /** What choosing it does. Without one the main button is just a label, e.g. "Connected". */
  run?: () => void
}

/**
 * The page's one connect control: the viewer's own account on the button
 * ("Connect for me", then "Connected"), and the workspace's account behind the
 * chevron, labelled by who it is for.
 */
function ConnectSplitButton({ primary, more, disabled }: { primary: ConnectAction; more: ConnectChoice[]; disabled: boolean }) {
  // The menu is never narrower than the whole split button.
  const group = React.useRef<HTMLDivElement>(null)
  const [menuWidth, setMenuWidth] = React.useState<number>()
  return (
    // Filled like the console's primary buttons, so it is the first thing you see.
    <div ref={group} className="inline-flex h-[34px] shrink-0 items-stretch overflow-hidden rounded-[var(--puffle-radius-md)] bg-puffle-fill text-puffle-on-fill shadow-[0_1px_2px_rgba(0,0,0,0.1)]">
      {primary.run ? (
        <button type="button" data-slot="connect-primary" aria-label={primary.name ?? primary.label} disabled={disabled} onClick={primary.run}
          className="px-3.5 text-action text-puffle-on-fill transition-opacity hover:opacity-85 outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 focus-visible:opacity-85 disabled:pointer-events-none disabled:opacity-60">
          {primary.label}
        </button>
      ) : (
        // Already connected: a status, not an action. The chevron holds what is left to do.
        <span data-slot="connect-primary" aria-label={primary.name ?? primary.label} className="flex cursor-default items-center px-3.5 text-action text-puffle-on-fill select-none">
          {primary.label}
        </span>
      )}
      {more.length > 0 && (
        <DropdownMenu onOpenChange={(open) => { if (open) setMenuWidth(group.current?.offsetWidth) }}>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label="More ways to connect" disabled={disabled}
              className="flex w-8 items-center justify-center border-l border-puffle-on-fill/20 text-puffle-on-fill transition-opacity hover:opacity-85 outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0 focus-visible:opacity-85 disabled:pointer-events-none disabled:opacity-60">
              <ChevronDownIcon aria-hidden className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <ConnectMenuContent choices={more} minWidth={menuWidth} />
        </DropdownMenu>
      )}
    </div>
  )
}

/** One titled block of the page: a small label over one plain outlined card. */
function DetailSection({ title, children, bare = false }: { title: string; children: React.ReactNode; bare?: boolean }) {
  return (
    <CardGroup title={title} variant="ghost" layout="none" headerClassName="mb-2 px-0 items-center" titleClassName="text-action text-puffle-muted"
      contentClassName={bare ? undefined : "overflow-hidden rounded-[12px] border border-[var(--puffle-border)]"}>
      {children}
    </CardGroup>
  )
}

/** One label and value line of the Information card. */
function InfoRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <span className="text-body text-puffle">{label}</span>
      <span className="min-w-0 truncate text-body text-puffle-muted">{value}</span>
    </div>
  )
}

export interface ToolDetailViewProps {
  tool: IntegrationItem
  onBack: () => void
  external?: ExternalInventory
  github?: GitHubConnectionSummary | null
  canManage?: boolean
  onExternalChanged?: (external: ExternalInventory) => void
  onGitHubChanged?: (github: GitHubConnectionSummary | null) => void
  onConnectWorkspace?: () => void
  onConnectPersonal?: () => void
  /** The workspace and its members, when the page already has them. */
  organization?: OrgDirectory | null
  /** Starts connecting this app as soon as it opens, from a card's connect menu. */
  startConnect?: "personal" | "workspace" | null
  onStartConnectHandled?: () => void
  /** Exact owner.name account keys that a blocked agent needs reconnected. */
  needsReconnect?: ReadonlySet<string>
  linkedLocation?: PluginLocation | null
  onLocationChange?: (location: PluginLocation) => void
  /**
   * The accounts have not been read yet this session. Until they are, the page
   * gives no verdict: an unread inventory would say "Connect" for an app that
   * is connected.
   */
  loading?: boolean
  className?: string
}

const DETAIL_SKELETON: readonly SkeletonBlock[] = [
  { kind: "rows", count: 1, title: true },
  { kind: "rows", count: 2, title: true }
]

type Panel = { scope: ConnectionScope; connection?: ExternalConnection; view: "permissions" | "accounts"; accessChange?: boolean; autoStart?: boolean }

export function ToolDetailView({
  tool, onBack, external = { status: "not_configured" }, github = null,
  canManage = true, onExternalChanged, onGitHubChanged, startConnect = null, onStartConnectHandled, organization: knownOrganization = null, needsReconnect, linkedLocation, onLocationChange, loading = false, className,
}: ToolDetailViewProps) {
  const slug = pluginSlug(tool)
  const integration = external.status === "ready"
    ? external.integrations.find((entry) => entry.slug === slug)
    : undefined
  const shown = integration ?? { slug, label: tool.title, protocol: null, connections: [], tools: [] }
  const connections: ExternalConnection[] = slug === "github"
    ? githubAccountConnections(github, external.status === "ready" && external.isolation === "executor", shown.connections)
    : shown.connections
  const [fetchedOrganization, setOrganization] = React.useState<OrgDirectory | null>(null)
  const organization = knownOrganization ?? fetchedOrganization
  React.useEffect(() => {
    // Given the organization, the names and avatars show at once; otherwise load it.
    if (knownOrganization) return
    let active = true
    getOrganization()
      .then((org) => {
        if (!org?.members) throw new Error("No organization directory.")
        if (active) setOrganization(org)
      })
      // Without it, accounts show their own names instead of their owners'.
      .catch(() => undefined)
    return () => { active = false }
  }, [knownOrganization])
  const isUsable = React.useCallback((connection: ExternalConnection) => usablePluginConnection({ slug }, connection), [slug])
  const [panel, setPanel] = React.useState<Panel | null>(null)
  // Saved token accounts can be renewed in place. Access changes use Vercel's
  // OAuth MCP route, as new accounts do in the connect window.
  const panelSlug = slug === "vercel-api" && panel?.accessChange ? "vercel" : slug
  // The panel names the app as this page does ("HubSpot"), not as the executor stores it ("hubspot").
  const panelIntegration = panelSlug === slug ? { ...shown, label: tool.title }
    : (external.status === "ready" ? external.integrations.find(entry => entry.slug === panelSlug) : undefined)
      ?? { slug: panelSlug, label: tool.title, protocol: null, connections: [], tools: [] }
  /** The plugin connect window, open on an audience when one was chosen. */
  const [connectWindow, setConnectWindow] = React.useState<{ scope?: ConnectionScope } | null>(null)
  const [accessTarget, setAccessTarget] = React.useState<ExternalConnection | null>(null)
  const [removal, setRemoval] = React.useState<ExternalConnection | null>(null)
  const [removing, setRemoving] = React.useState(false)
  const [failure, setFailure] = React.useState<string | null>(null)
  const accessFinishing = React.useRef(false)
  const appliedLink = React.useRef<string | null>(null)
  const closePanel = () => { setPanel(null); setFailure(null); onLocationChange?.({ plugin: slug }) }
  const openPanel = (next: Panel) => {
    setFailure(null)
    setPanel(next)
    const location: PluginLocation = { plugin: slug, section: next.view,
      ...(next.connection ? { account: `${next.connection.owner}.${next.connection.name}` } : {}) }
    appliedLink.current = JSON.stringify(location)
    onLocationChange?.(location)
  }
  React.useEffect(() => {
    if (loading || external.status !== "ready" || linkedLocation?.plugin !== slug) return
    const key = JSON.stringify(linkedLocation)
    if (appliedLink.current === key) return
    appliedLink.current = key
    if (!linkedLocation.section) { setPanel(null); return }
    const connection = linkedLocation.account
      ? connections.find((entry) => `${entry.owner}.${entry.name}` === linkedLocation.account)
      : undefined
    if (linkedLocation.account && !connection) {
      setPanel(null)
      setFailure("This account is no longer available to you. Choose an available account below.")
      return
    }
    setPanel({ view: linkedLocation.section, connection, scope: connection?.owner === "org" ? "workspace" : "personal" })
  }, [linkedLocation, slug, loading, external.status, connections])
  const finishAccessChange = async (fresh: ExternalInventory) => {
    if (!panel?.accessChange || !panel.connection || accessFinishing.current) return
    if (fresh.status !== "ready") {
      setFailure("The new account could not be verified. The previous account has been kept. Refresh and try again.")
      return
    }
    accessFinishing.current = true
    onExternalChanged?.(fresh)
    try {
      // Legacy GitHub callbacks already move the selected installation.
      if (slug !== "github" || (fresh.status === "ready" && fresh.isolation === "executor")) {
        const updated = await removePluginConnection(slug, panel.connection.name, panel.connection.owner === "org" ? "org" : "user")
        onExternalChanged?.(updated)
      }
      const verified = await listConnections({ fresh: true })
      onExternalChanged?.(verified.external)
      onGitHubChanged?.(verified.github)
      closePanel()
    } catch (cause) {
      closePanel()
      setFailure(`Access was updated, but the previous account could not be removed. ${cause instanceof Error ? cause.message : "Refresh and try again."}`)
    } finally { accessFinishing.current = false }
  }
  const disconnect = async () => {
    if (!removal || removing) return
    setRemoving(true)
    setFailure(null)
    try {
      const updated = await removePluginConnection(slug, removal.name, removal.owner === "org" ? "org" : "user")
      onExternalChanged?.(updated)
      const verified = await listConnections({ fresh: true })
      if (verified.external.status !== "ready") throw new Error("Could not confirm that this account was disconnected. Refresh and try again.")
      const stillPresent = slug === "github" && verified.external.isolation !== "executor"
        ? verified.github?.accounts.some((account) => `github-${account.installationId}` === removal.name && account.owner === removal.owner)
        : verified.external.integrations.find((entry) => entry.slug === slug)?.connections.some((connection) => connection.name === removal.name && connection.owner === removal.owner)
      onExternalChanged?.(verified.external)
      onGitHubChanged?.(verified.github)
      if (stillPresent) throw new Error("Could not confirm that this account was disconnected. Refresh and try again.")
      setRemoval(null)
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : "Could not disconnect this account.")
    } finally { setRemoving(false) }
  }

  const unavailable = external.status === "failed"
  const workspaceName = organization?.name.trim() || "your workspace"
  const scopeAction = (scope: ConnectionScope) => {
    const scopeConnections = connections.filter((connection) => (connection.member === null ? "workspace" : "personal") === scope)
    const hasAccount = scopeConnections.some(isUsable)
    const savedAccount = scopeConnections.find(isUsable) ?? scopeConnections[0]
    const manageAccount = savedAccount !== undefined && (scope === "workspace" || slug !== "github")
    const addAccount = () => { setFailure(null); setConnectWindow({ scope }) }
    const state = hasAccount ? "connected" : manageAccount ? "reconnect" : "connect"
    // Managing a working account just opens it; anything that connects starts at once.
    const run = manageAccount ? () => openPanel({ scope, view: "accounts", connection: savedAccount, autoStart: state === "reconnect" }) : addAccount
    const main: ConnectAction = scope === "personal"
      ? state === "connected"
        ? { label: "Connected" }
        : { label: state === "reconnect" ? "Reconnect" : "Connect for me", run }
      : { label: state === "reconnect" ? "Reconnect" : `${state === "connected" ? "Connected" : "Connect"} at ${workspaceName}`, run }
    return { main, add: addAccount, state, connect: run }
  }
  const personalAction = scopeAction("personal")
  // Which audiences this plugin connects for, and whether you may add another
  // account of your own, come from the one policy table (lib/connection-policy).
  const allowsPersonal = allowsAudience(slug, "personal")
  const canAddPersonal = canAddAccount(slug, "personal", connections.filter((connection) => connection.member !== null).length)
  const workspaceAction = canManage && allowsAudience(slug, "workspace") ? scopeAction("workspace") : null
  const workspaceHeld = connections.some((connection) => connection.member === null)
  const needsRepair = (connection: ExternalConnection) =>
    !isUsable(connection) || needsReconnect?.has(`${connection.owner}.${connection.name}`) === true
  const reconnectAccount = (connection: ExternalConnection) =>
    openPanel({ scope: connection.member === null ? "workspace" : "personal", connection, view: "accounts", autoStart: true })
  // Only the accounts this viewer may repair are offered for it.
  const repairable = unavailable ? [] : connections.filter((connection) => needsRepair(connection) && (connection.member !== null || canManage))
  // The page's only Reconnect is the main button: your own broken account first, then the workspace's.
  const repairTarget = repairable.find((connection) => connection.member !== null) ?? repairable[0]
  // A plugin connected only for the organization leads with that account instead of your own.
  const primaryAction: ConnectAction = unavailable ? { label: "Account status unavailable", run: () => {} }
    : repairTarget ? { label: "Reconnect", run: () => reconnectAccount(repairTarget) }
    : allowsPersonal ? personalAction.main
      : workspaceAction ? workspaceAction.main
        : { label: workspaceHeld ? `Connected at ${workspaceName}` : "An admin connects this" }
  // Behind the chevron, one way to add an account; the connect window asks who it is for.
  // It is left out while the main button already opens that window.
  const canConnectAnother = (allowsPersonal && canAddPersonal) || (workspaceAction !== null && !workspaceHeld)
  const moreActions: ConnectChoice[] = [
    // While the main button reconnects the workspace's account, your own connect moves here.
    ...(allowsPersonal && repairTarget?.member === null && personalAction.main.run ? [{ label: personalAction.main.label, run: personalAction.main.run }] : []),
    ...(allowsPersonal && personalAction.state !== "connect" && canConnectAnother
      ? [{ label: "Connect another account", run: () => { setFailure(null); setConnectWindow({}) } }]
      : []),
  ]

  // A card's "Connect for me" or "Connect at ..." lands here and starts at once.
  // From a card, "Connect for me" connects, and once connected the same choice adds another account.
  const startAction = startConnect === "workspace" ? workspaceAction?.connect
    : startConnect === "personal" && allowsPersonal
      ? personalAction.state === "connected" ? canAddPersonal ? personalAction.add : undefined : personalAction.connect
    : undefined
  const startActionRef = React.useRef(startAction)
  startActionRef.current = startAction
  React.useEffect(() => {
    if (startConnect === null || loading) return
    if (!unavailable) startActionRef.current?.()
    onStartConnectHandled?.()
  }, [startConnect, loading, unavailable, onStartConnectHandled])

  const hasUsableAccount = connections.some(isUsable)
  const slackBotNote = slug === "slack" ? "Connect your own Slack account to use tools. Manage the Puffle bot under Channels → Slack messaging." : null

  const backButton = (
    <div className="flex items-center">
      <button
        type="button"
        onClick={onBack}
        className="group inline-flex items-center gap-1.5 text-action text-puffle-muted hover:text-puffle transition-colors cursor-pointer"
      >
        <ArrowLeftIcon className="size-3.5 transition-transform group-hover:-translate-x-0.5" />
        <span>Plugins</span>
      </button>
    </div>
  )
  const appHeading = (
    <div className="flex min-w-0 items-center gap-3">
      <div className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-[var(--puffle-radius-md)] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] text-puffle [&>svg]:size-6 [&>img]:size-6 [&>img]:object-contain">
        {tool.logo}
      </div>
      <div className="min-w-0">
        <PageTitle className="leading-6">{slug === "slack" ? "Slack tools" : tool.title}</PageTitle>
        <SubtitleText>{tool.headline || tool.description}</SubtitleText>
      </div>
    </div>
  )

  if (loading) {
    return (
      <div data-slot="tool-detail-view" aria-busy="true" className={cn("w-full space-y-6", className)}>
        {backButton}
        <div className="space-y-4">
          {appHeading}
          <div className="border-t border-[var(--puffle-border)]" />
        </div>
        <p role="status" className="sr-only">Loading accounts...</p>
        <SkeletonBlocks blocks={DETAIL_SKELETON} />
      </div>
    )
  }

  return (
    <div data-slot="tool-detail-view" className={cn("w-full space-y-6", className)}>
      {backButton}

      {/* Header: the app, one line about it, and the one connect control. */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {appHeading}
          <ConnectSplitButton primary={primaryAction} more={unavailable ? [] : moreActions} disabled={unavailable} />
        </div>
        {slug === "vercel-api" && !unavailable && <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--puffle-radius-md)] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] px-4 py-3">
          <p className="text-body text-puffle-muted">Vercel sign-in is available if your saved token stops working. Your token account stays until you remove it.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={connectionRowButtonClassName}
              onClick={() => setConnectWindow({ scope: "personal" })}>
              Connect with Vercel sign-in
            </button>
            {canManage && <button type="button" className={connectionRowButtonClassName}
              onClick={() => setConnectWindow({ scope: "workspace" })}>
              Connect workspace with Vercel sign-in
            </button>}
          </div>
        </div>}
        <div className="border-t border-[var(--puffle-border)]" />
      </div>

      {failure && !panel && !removal && <Notice tone="error">{failure}</Notice>}
      {external.status !== "ready" && <p role="status" className="text-body text-puffle-muted">{external.status === "failed" ? external.message : "Apps are not set up for this workspace yet. A workspace admin does this once."}</p>}
      {/* Message only: the header's main button does the reconnecting. */}
      {repairable.length > 0 && <Notice tone="warning">
        {`Puffle can't use ${repairable.length === 1 ? `this ${tool.title} account` : `${repairable.length} ${tool.title} accounts`} until ${repairable.length === 1 ? "it's" : "they're"} reconnected.`}
      </Notice>}

      {connections.length > 0 && (
        <DetailSection title="Accounts">
          {(["workspace", "personal"] as const).map((scope) => {
            const scopeConnections = connections.filter((connection) => (connection.member === null ? "workspace" : "personal") === scope)
            if (scopeConnections.length === 0) return null
            return <section key={scope} aria-label={scope === "workspace" ? "Organization accounts" : "Personal accounts"}
              className="border-t border-[var(--puffle-border)] first:border-t-0">
              <h4 className="px-4 pt-3 text-action text-puffle-muted">{scope === "workspace" ? `Everyone at ${workspaceName}` : "Personal"}</h4>
              <div className="mx-4 divide-y divide-[var(--puffle-border)]">
                  {scopeConnections.map((connection) => {
                    const editable = scope === "personal" || canManage
                    const gitAccount = githubAccountFor(github ?? null, connection)
                    const person = connection.member === null ? null : organization?.members.find((member) => member.userId === accountOwner(connection)) ?? null
                    // A personal account is shown under its owner's name; the provider's
                    // own name for it (often an email) becomes the second line.
                    const providerLabel = providerAccountLabel(connection)
                    const ownerName = person?.name ?? (connection.member !== null ? connection.addedBy?.name : undefined)
                    const google = googleAccountService(shown.slug)
                    const title = google ? accountName(connection, false) : ownerName ?? accountName(connection, false)
                    const secondLine = google
                      ? providerLabel ? ownerName ? `Connected by ${ownerName}` : null : "Reconnect to show your Google email"
                      : ownerName
                      ? providerLabel && providerLabel !== ownerName ? providerLabel : person?.email ?? null
                      : connection.member === null && connection.addedBy ? `Connected by ${connection.addedBy.name}` : null
                    // The owner's face for a personal account, whoever connected a shared one.
                    const face = person ?? connection.addedBy ?? null
                    const reconnect = () => reconnectAccount(connection)
                    const actions: MemberStatusAction[] = editable ? [
                      { label: "Reconnect", name: `Reconnect ${accountName(connection)}`, onSelect: reconnect },
                      ...(canManage && slug !== "slack" ? [{ label: "Manage access", name: `Manage access for ${accountName(connection)}`, onSelect: () => setAccessTarget(connection) }] : []),
                      ...(gitAccount?.managementUrl ? [{ label: "Configure in GitHub", onSelect: () => { window.open(gitAccount.managementUrl ?? undefined, "_blank", "noopener,noreferrer") } }] : []),
                      { label: "Disconnect", name: `Disconnect ${accountName(connection)}`, destructive: true, onSelect: () => { setFailure(null); setRemoval(connection) } },
                    ] : []
                    return <MemberStatusRow key={`${connection.owner}:${connection.name}`} className="py-3"
                      name={title}
                      email={secondLine}
                      imageUrl={face?.imageUrl ?? null}
                      avatarName={face?.name}
                      icon={face ? undefined : tool.logo}
                      isYou={person?.you ?? false}
                      status={needsRepair(connection) ? "needs-attention" : "connected"}
                      actions={actions} />
                  })}
              </div>
            </section>
          })}
        </DetailSection>
      )}

      {/* The real actions, and whether each runs, asks first or never runs, once an account can be used. */}
      <DetailSection title="Permissions" bare={hasUsableAccount}>
        {/* Notes go inside the card's padding, or below the card once it is the permissions list. */}
        {hasUsableAccount
          ? <>
              <PluginPermissions variant="card" integration={{ ...shown, label: tool.title }} external={external} github={slug === "github" ? github : null}
                canManage={canManage} onExternalChanged={(next) => onExternalChanged?.(next)} onError={setFailure} />
              {slackBotNote && <p className="mt-2 text-body text-puffle-muted">{slackBotNote}</p>}
            </>
          : <div className="space-y-3 px-4 py-3.5">
              <p className="text-body text-puffle-muted">Reconnect an account to choose what Puffle can do in {tool.title}.</p>
              <ConnectionTokenGuidance integration={slug} />
              {slackBotNote && <p className="text-body text-puffle-muted">{slackBotNote}</p>}
            </div>}
      </DetailSection>

      <DetailSection title="Information">
        <div className="divide-y divide-[var(--puffle-border)]">
          {(tool.overview || tool.description) && <p className="px-4 py-3 text-body text-puffle">{tool.overview || tool.description}</p>}
          {tool.category !== "Custom" && <InfoRow label="Category" value={tool.category} />}
          <InfoRow label="Accounts" value={`${connections.length} connected`} />
        </div>
      </DetailSection>

      {panel && <Modal title={tool.title} mark={tool.logo} brand maxWidth="md" smoothHeight bodyClassName="!pb-0" onClose={closePanel} error={failure} onDismissError={() => setFailure(null)}>
        <PluginPanel key={`${panelSlug}:${panel.connection?.owner}:${panel.connection?.name}:${panel.scope}:${panel.view}:${panel.accessChange}`}
          integration={panelIntegration} external={external} github={slug === "github" ? github : null} canManage={canManage}
          onExternalChanged={(next) => onExternalChanged?.(next)} onGitHubChanged={(next) => onGitHubChanged?.(next)}
          onClose={closePanel} onError={setFailure}
          initialView={panel.view} defaultScope={panel.scope} targetConnection={panelSlug === slug ? panel.connection : undefined}
          startNewAccount={panelSlug !== slug}
          autoStart={panel.autoStart ?? false}
          accessChangeScope={panel.accessChange ? panel.scope : undefined} onAccessChangeConnected={(next) => void finishAccessChange(next)} />
      </Modal>}
      {connectWindow && <PluginConnectModal tool={tool} external={external} github={github} canManage={canManage}
        workspaceName={workspaceName} initialScope={connectWindow.scope}
        onExternalChanged={(next) => onExternalChanged?.(next)} onGitHubChanged={(next) => onGitHubChanged?.(next)}
        onClose={() => setConnectWindow(null)} />}
      {accessTarget && <ManageAccessDialog connection={accessTarget} name={tool.title}
        workspaceAccountAvailable={!connections.some((connection) => connection.member === null)}
        onCancel={() => setAccessTarget(null)} onConfirm={(scope) => {
        if (scope === "workspace" && accessTarget.member !== null && connections.some((connection) => connection.member === null)) return
        if (scope !== (accessTarget.member === null ? "workspace" : "personal")) openPanel({ scope, connection: accessTarget, view: "accounts", accessChange: true })
        setAccessTarget(null)
      }} />}
      {removal && <ConfirmDialog title={`Disconnect ${accountName(removal)}?`} busy={removing} busyLabel="Disconnecting" confirmLabel="Disconnect" onCancel={() => setRemoval(null)} onConfirm={() => void disconnect()}>
        {failure && <Notice tone="error">{failure}</Notice>}
        <p>This removes saved access for this account from Puffle.</p>
      </ConfirmDialog>}
    </div>
  )
}
