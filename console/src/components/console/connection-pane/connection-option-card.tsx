"use client"

import { PuffleMark } from "@/components/puffle-mark"
import * as React from "react"
import { CheckIcon, LoaderIcon, PlusIcon, UserIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export type ConnectionCardState = "not_connected" | "waiting" | "connected"

export interface ConnectionOptionCardProps {
  type: "workspace" | "personal" | string
  toolTitle?: string
  toolLogo: React.ReactNode
  title: string
  description: string
  buttonText?: string
  accountLabels?: string[]
  isConnecting?: boolean
  disabled?: boolean
  connectionState?: ConnectionCardState
  connected?: boolean
  onConnect?: () => void
  onAddAccount?: () => void
  onReopen?: () => void
  className?: string
}

export function ConnectionOptionCard({
  type,
  toolTitle,
  toolLogo,
  title,
  description,
  buttonText,
  accountLabels = [],
  isConnecting = false,
  disabled = false,
  connectionState,
  connected = false,
  onConnect,
  onAddAccount,
  onReopen,
  className,
}: ConnectionOptionCardProps) {
  // Resolve active state (support explicit connectionState, fallback to connected boolean)
  const state: ConnectionCardState = connectionState ?? (connected ? "connected" : "not_connected")
  const isWaiting = state === "waiting"
  const isConnected = state === "connected"

  const defaultButtonText = buttonText || `Connect ${type === "workspace" ? "for everyone" : "just for me"}`

  // Extract / interpolate tool name for dynamic connected titles and descriptions
  const toolName =
    toolTitle ||
    title
      .replace(/^(Connect\s+(your\s+)?|Workspace\s+)/i, "")
      .replace(/\s+(to your workspace|for everyone|just for me|account(\s+is\s+connected)?)$/i, "")
      .trim() ||
    "Tool"

  const displayedTitle = isConnected
    ? type === "workspace"
      ? `${toolName} is connected for everyone`
      : `${toolName} is connected just for you`
    : title

  const displayedDescription = isConnected
    ? type === "workspace"
      ? `Everyone in your workspace can now use ${toolName} across shared chats and agents.`
      : `Puffle can now read, search, and perform actions in ${toolName} during your personal chats.`
    : description

  return (
    <div
      data-slot="connection-option-card"
      className={cn(
        "relative flex h-full min-w-0 flex-col justify-between rounded-lg border p-3",
        isConnected ? "border-[var(--ok-border)] bg-card" : "border-border bg-card",
        className
      )}
    >
      <div>
        {isConnected && <div data-slot="connection-option-connected" role="status"
          aria-label={`${toolName} connected ${type === "workspace" ? "for everyone" : "just for you"}`}
          className="absolute right-3 top-3 flex size-5 items-center justify-center rounded-full bg-[var(--ok-border)] text-[var(--ok-text)]">
          <CheckIcon aria-hidden className="size-3.5" />
          <span className="sr-only">Connected</span>
        </div>}
        {/* Connector Banner Art: (Puffle / User) on Left -> Connector -> Tool on Right */}
        <div className="flex h-16 items-center justify-center rounded-md bg-muted/40 px-3">
          <div className="flex items-center gap-2 sm:gap-2.5">
            {/* Left Badge: Puffle Org Logo (Workspace) or User Profile (Personal) */}
            <div className="size-10 rounded-[6px] bg-card border border-[#EAEAEA] dark:border-border flex items-center justify-center shadow-xs text-[#18181B] dark:text-foreground">
              {type === "workspace" ? (
                <PuffleMark
                  role="img"
                  aria-label="Puffle"
                  aria-hidden={false}
                  className="size-6 object-contain"
                />
              ) : (
                <div className="flex size-6 items-center justify-center">
                  <UserIcon className="size-5 text-[#3F3F3F] dark:text-foreground" />
                </div>
              )}
            </div>

            {/* Connector Line: Dashed with pulse/ping indicator when waiting */}
            {isWaiting ? (
              <div className="relative w-14 sm:w-20 flex items-center justify-center">
                <div className="w-full border-t border-dashed border-foreground/50 animate-pulse" />
                <span className="absolute size-2 rounded-full bg-foreground animate-ping opacity-75" />
                <span className="absolute size-1.5 rounded-full bg-foreground" />
              </div>
            ) : isConnected ? (
              <div className="w-14 sm:w-20 border-t border-[var(--ok-border)]" />
            ) : (
              <div className="w-14 sm:w-20 border-t border-dashed border-[#C5C5C5] dark:border-muted-foreground/40" />
            )}

            {/* Right Badge: Tool Logo for both Workspace and Personal */}
            <div
              className={cn(
                "size-10 rounded-[6px] bg-card border border-[#EAEAEA] dark:border-border flex items-center justify-center shadow-xs text-[#18181B] dark:text-foreground transition-all",
                isWaiting && "ring-2 ring-foreground/20 animate-pulse"
              )}
            >
              <div className="flex size-6 items-center justify-center [&>svg]:size-5 [&>img]:size-5 [&>img]:object-contain">
                {toolLogo}
              </div>
            </div>
          </div>
        </div>

        {/* Content */}
        <div className="my-3">
          <h4 className="text-action text-foreground">
            {displayedTitle}
          </h4>
          <p className="mt-1 text-caption text-muted-foreground">
            {displayedDescription}
          </p>
          {isConnected && accountLabels.length > 0 && <p className="mt-2 break-words text-caption text-foreground" aria-label="Connected accounts">
            Signed in as {accountLabels.join(", ")}
          </p>}
        </div>
      </div>

      {/* Action Button / Waiting State / Connected State */}
      <div className="flex min-h-[30px] flex-wrap items-center gap-2">
        {isConnected ? (
          <>
            {onConnect && <button type="button" className="button" aria-label={defaultButtonText} disabled={disabled} onClick={onConnect}>{defaultButtonText.startsWith("Manage ") ? "Manage account" : defaultButtonText}</button>}
            {type !== "workspace" && onAddAccount && <button type="button" className="button gap-1.5" aria-label={`Add another account ${type === "workspace" ? "for everyone" : "just for me"}`} disabled={disabled} onClick={onAddAccount}>
              <PlusIcon aria-hidden className="size-3" />
              <span>Add account</span>
            </button>}
          </>
        ) : isWaiting ? (
          <div
            data-slot="connection-option-waiting"
            className="w-full flex flex-col sm:flex-row sm:items-center justify-between gap-1 text-caption"
          >
            <span className="text-[#7A7979] dark:text-muted-foreground font-normal">
              Waiting for you to finish connecting...
            </span>
            {onReopen && (
              <button
                type="button"
                onClick={onReopen}
                className="font-medium text-[#3F3F3F] hover:text-[#18181B] dark:text-muted-foreground dark:hover:text-foreground underline underline-offset-2 transition-colors cursor-pointer bg-transparent border-none p-0 text-left sm:text-right shrink-0 select-none"
              >
                Reopen connection tab
              </button>
            )}
          </div>
        ) : (
          <button
            type="button"
            onClick={onConnect}
            disabled={disabled || isConnecting}
            className="button gap-1.5"
          >
            {isConnecting ? (
              <>
                <span>Connecting</span>
                <LoaderIcon className="size-3.5 animate-spin text-[#7A7979] dark:text-muted-foreground" />
              </>
            ) : (
              <>
                <span>{defaultButtonText}</span>
                <PlusIcon className="size-3.5" />
              </>
            )}
          </button>
        )}
      </div>
    </div>
  )
}
