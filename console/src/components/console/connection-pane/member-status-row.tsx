"use client"

import * as React from "react"
import { ChevronDownIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { OwnerAvatar } from "@/components/console/owner-avatar"
import { StatusDot, type StatusDotTone } from "@/components/ui/status-dot"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export type ConnectionStatusType = "connected" | "unconnected" | "needs-attention"

/** One choice in an account's status menu. */
export interface MemberStatusAction {
  /** What the menu shows, such as "Reconnect". */
  label: string
  /** The accessible name when the menu label alone is ambiguous, such as "Reconnect Work Linear". */
  name?: string
  onSelect: () => void
  destructive?: boolean
}

export interface MemberStatusRowProps {
  name: string
  /** A second line under the name, such as an email address. */
  email?: string | null
  imageUrl?: string | null
  /** Whose avatar it is, when that is not the row's name, such as who connected a shared account. */
  avatarName?: string
  isYou?: boolean
  status?: ConnectionStatusType
  statusLabel?: string
  /** Shown in place of the person's avatar, such as the app's logo. */
  icon?: React.ReactNode
  /** What the status menu offers. With none, the status is plain text. */
  actions?: MemberStatusAction[]
  className?: string
}

const STATUS_TEXT: Record<ConnectionStatusType, string> = {
  "connected": "Connected",
  "needs-attention": "Needs attention",
  "unconnected": "Not connected",
}

const STATUS_TONE: Record<ConnectionStatusType, StatusDotTone> = {
  "connected": "success",
  "needs-attention": "warning",
  "unconnected": "muted",
}

/**
 * One account or person: avatar, name with a "You" chip, a quiet second line,
 * and on the right a status that opens that account's actions.
 */
export function MemberStatusRow({
  name,
  email,
  imageUrl,
  avatarName,
  isYou,
  status = "connected",
  statusLabel,
  icon,
  actions = [],
  className,
}: MemberStatusRowProps) {
  const statusText = statusLabel ?? STATUS_TEXT[status]
  // One box for both forms, with the chevron's slot kept when there is no menu,
  // so stacked rows line their statuses up whether or not they open a menu.
  const statusClassName = cn(
    "inline-flex shrink-0 items-center gap-1.5 rounded-[var(--puffle-radius-sm)] px-1.5 py-1 text-body select-none",
    status === "connected" ? "text-puffle" : "text-puffle-muted"
  )
  const statusMark = (
    <>
      <StatusDot tone={STATUS_TONE[status]} />
      <span>{statusText}</span>
    </>
  )

  return (
    <div data-slot="member-status-row" className={cn("flex items-center justify-between gap-3", className)}>
      <div className="flex min-w-0 items-center gap-3">
        {icon ? (
          <div className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-[var(--puffle-radius-sm)] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] text-puffle [&>svg]:size-5 [&>img]:size-5 [&>img]:object-contain">
            {icon}
          </div>
        ) : (
          <OwnerAvatar name={avatarName ?? name} imageUrl={imageUrl} ariaLabel={avatarName ?? name} className="size-8 shrink-0 text-chip" />
        )}
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-item-title text-puffle">{name}</span>
            {isYou && (
              <span className="shrink-0 rounded-[4px] border border-[var(--puffle-border)] px-1.5 text-chip text-puffle-muted">
                You
              </span>
            )}
          </div>
          {email && <div className="truncate text-body text-puffle-muted">{email}</div>}
        </div>
      </div>

      {actions.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`${statusText}, options for ${name}`}
              className={cn(statusClassName, "cursor-pointer transition-colors hover:bg-[var(--puffle-page)] focus:outline-none focus-visible:bg-[var(--puffle-page)]")}
            >
              {statusMark}
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-puffle-muted" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4}>
            {actions.map((action) => (
              <DropdownMenuItem
                key={action.label}
                aria-label={action.name ?? action.label}
                variant={action.destructive ? "destructive" : "default"}
                onClick={action.onSelect}
              >
                {action.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <div className={statusClassName}>
          {statusMark}
          <span aria-hidden className="size-3.5 shrink-0" />
        </div>
      )}
    </div>
  )
}
