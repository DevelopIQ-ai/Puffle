"use client"

import * as React from "react"
import { OwnerAvatar } from "@/components/console/owner-avatar"
import { cn } from "@/lib/utils"
import { Hint } from "@/components/ui/hint"

export interface ConnectedUser {
  userId?: string
  name: string
  imageUrl?: string | null
}

export interface ConnectedUserAvatarsProps {
  users: ConnectedUser[]
  className?: string
  maxVisible?: number
}

export function ConnectedUserAvatars({
  users,
  className,
  maxVisible = 3,
}: ConnectedUserAvatarsProps) {
  if (!users || users.length === 0) return null

  if (users.length === 1) {
    const user = users[0]
    return (
      <div
        data-slot="connected-user-single"
        className={cn(
          "size-[18px] shrink-0 rounded-full border border-white dark:border-card overflow-hidden bg-muted flex items-center justify-center",
          className
        )}
      >
        <OwnerAvatar
          name={user.name}
          imageUrl={user.imageUrl}
          className="!size-full !w-full !h-full text-[7.5px] font-medium !rounded-full !border-0 flex items-center justify-center"
          title={user.name}
          ariaLabel={`Connected user: ${user.name}`}
        />
      </div>
    )
  }

  const visible = users.slice(0, maxVisible)
  const remaining = users.length - maxVisible

  // Each avatar shows its own name on hover, so the row has no tooltip of its own.
  return (
    <div
      data-slot="connected-user-pane"
      className={cn("flex items-center -space-x-1.5 isolate", className)}
    >
      {visible.map((user, idx) => (
        <div
          key={user.userId || `${user.name}-${idx}`}
          style={{ zIndex: 10 - idx }}
          className="relative size-[18px] shrink-0 rounded-full border border-white dark:border-card overflow-hidden bg-muted flex items-center justify-center"
        >
          <OwnerAvatar
            name={user.name}
            imageUrl={user.imageUrl}
            className="!size-full !w-full !h-full text-[7.5px] font-medium !rounded-full !border-0 flex items-center justify-center"
            title={user.name}
            ariaLabel={`Connected user: ${user.name}`}
          />
        </div>
      ))}
      {remaining > 0 && (
        <Hint label={`${remaining} more connected user${remaining > 1 ? "s" : ""}`}>
          <div
            style={{ zIndex: 10 - visible.length }}
            className="relative size-[18px] shrink-0 rounded-full border border-white dark:border-card bg-tray text-[7.5px] font-medium text-[#7A7979] dark:text-muted-foreground flex items-center justify-center select-none"
          >
            +{remaining}
          </div>
        </Hint>
      )}
    </div>
  )
}
