"use client"

import * as React from "react"
import { CheckIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { PluginPanel } from "../connection-management"
import { Modal } from "@/components/ui/modal"
import { allowsAudience, canAddAccount } from "@/lib/connection-policy"
import { githubAccountConnections } from "@/lib/github-connection"
import type { IntegrationItem } from "./data"
import type {
  ConnectionScope, ExternalInventory, GitHubConnectionSummary,
} from "@/lib/console-api"
import { pluginSlug } from "@/lib/plugin-connections"

export interface PluginConnectModalProps {
  tool: IntegrationItem
  external: ExternalInventory
  github: GitHubConnectionSummary | null
  canManage: boolean
  workspaceName: string
  /** The audience to select first, when it is still on offer. */
  initialScope?: ConnectionScope
  onExternalChanged: (external: ExternalInventory) => void
  onGitHubChanged: (github: GitHubConnectionSummary | null) => void
  onClose: () => void
}

/**
 * The one window for connecting a plugin: who the account is for, then one
 * Connect. Clicking outside it or pressing Escape closes it, except while a
 * sign-in or key form is under way, so that sign-in always has somewhere to
 * return to and a half-typed key is never lost.
 */
export function PluginConnectModal({
  tool, external, github, canManage, workspaceName, initialScope,
  onExternalChanged, onGitHubChanged, onClose,
}: PluginConnectModalProps) {
  const toolSlug = pluginSlug(tool)
  // Vercel's saved-token plugin adds new accounts through its own sign-in.
  const slug = toolSlug === "vercel-api" ? "vercel" : toolSlug
  const found = external.status === "ready" ? external.integrations.find((entry) => entry.slug === slug) : undefined
  // The window names the app as the Plugins page does ("HubSpot"), not as the executor stores it.
  const integration = { ...(found ?? { slug, protocol: null, connections: [], tools: [] }), label: tool.title }
  const connections = slug === "github"
    ? githubAccountConnections(github, external.status === "ready" && external.isolation === "executor", integration.connections)
    : integration.connections

  // Only the audiences the plugin's policy still allows are offered. Once the
  // organization has its account, only your own is left.
  const offers: Record<ConnectionScope, boolean> = {
    personal: allowsAudience(slug, "personal")
      && canAddAccount(slug, "personal", connections.filter((connection) => connection.member !== null).length),
    workspace: canManage && allowsAudience(slug, "workspace")
      && !connections.some((connection) => connection.member === null),
  }
  const offered = (["personal", "workspace"] as const).filter((scope) => offers[scope])
  const [scope, setScope] = React.useState<ConnectionScope | null>(
    initialScope && offers[initialScope] ? initialScope : offered[0] ?? null,
  )
  const [busy, setBusy] = React.useState(false)
  // Who the account is for shows only while Connect can be pressed; once it runs, only the connection shows.
  const [ready, setReady] = React.useState(true)

  return (
    <Modal title={tool.title} mark={tool.logo} brand maxWidth="md" smoothHeight dismissible={!busy}
      slot="plugin-connect-modal" bodyClassName="!pb-0" onClose={onClose}>
      <div className="flex flex-col gap-5">
        {/* What Puffle does once it is connected, so the choice below is an informed one. */}
        <div className="text-body text-puffle-muted">{tool.overview || tool.description}</div>

        {offered.length > 0 && ready && (
          <section className="mt-3 flex shrink-0 flex-col gap-2.5">
            <span className="text-chip text-puffle-muted">Choose access</span>
            <div role="radiogroup" aria-label="Who can use this account" className={cn("grid gap-2.5", offered.length > 1 && "grid-cols-2")}>
              {offered.map((option) => (
                <ScopeOption key={option} selected={scope === option} onSelect={() => { if (!busy) setScope(option) }}
                  title={option === "workspace" ? "Organization" : "Personal"} />
              ))}
            </div>
          </section>
        )}

        {scope ? (
          // A new panel per audience, so switching never carries a half-started connection across.
          <PluginPanel key={scope} variant="connect" onBusyChange={setBusy} onReadyChange={setReady}
            integration={integration} external={external} github={slug === "github" ? github : null} canManage={canManage}
            onExternalChanged={onExternalChanged} onGitHubChanged={onGitHubChanged}
            onClose={onClose} initialView="accounts" defaultScope={scope} startNewAccount />
        ) : (
          <div role="status" className="text-body text-puffle-muted">
            {allowsAudience(slug, "personal")
              ? `${tool.title} allows one account per person, and yours is already connected.`
              : `${tool.title} connects once for the whole workspace. Ask a workspace admin to connect it.`}
          </div>
        )}
      </div>
    </Modal>
  )
}

/** One audience option: its name, with a filled tick on the right once it is chosen. */
function ScopeOption({ title, selected, onSelect }: {
  title: string
  selected: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex h-[36px] min-w-0 items-center justify-between gap-2 rounded-[8px] border px-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--puffle-border-strong)]",
        selected
          ? "border-[var(--puffle-border-strong)] bg-[var(--puffle-tray)]"
          : "border-[var(--puffle-border)] bg-[var(--puffle-surface)] hover:border-[var(--puffle-border-strong)]",
      )}
    >
      <span className="truncate text-action text-puffle">{title}</span>
      <span aria-hidden className={cn(
        "flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors",
        selected ? "border-transparent bg-puffle-fill text-puffle-on-fill" : "border-[var(--puffle-border-strong)]",
      )}>
        {selected && <CheckIcon className="size-2.5" />}
      </span>
    </button>
  )
}
