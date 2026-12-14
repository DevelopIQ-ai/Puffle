import * as React from "react"
import { cn } from "@/lib/utils"
import {
  ConnectedUserAvatars,
  type ConnectedUser,
} from "@/components/console/connection-pane/connected-user-avatars"

export interface AppCardProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** The app's logo, shown in a 40px tile. A string is an image URL. */
  logo: React.ReactNode
  /** The app's name, e.g. "Linear". */
  title: React.ReactNode
  /** One or two lines on what the app does for you. */
  description?: React.ReactNode
  /** Small marks beside the name, such as who owns it. */
  badges?: React.ReactNode
  /** Teammates who have connected their own account, shown beside the name. */
  connectedUsers?: ConnectedUser[]
  /** The card's one action, top right: "Connect", "Connected", "Details". */
  action?: React.ReactNode
  /** A short status pinned to the card's bottom right, such as "Needs attention". */
  status?: React.ReactNode
}

/** An app's logo in its 40px tile, or on its own at one size when bare. A string is an image URL. */
export function AppLogo({ logo, bare = false }: { logo: React.ReactNode; bare?: boolean }) {
  return (
    <div
      data-slot="app-card-logo"
      className={bare
        ? "flex size-[30px] shrink-0 items-center justify-center text-puffle [&>*]:size-[30px] [&>img]:object-contain"
        : "flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-[10px] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] text-puffle dark:border-[var(--puffle-control)] dark:bg-[var(--puffle-chip)] [&>img]:size-6 [&>img]:object-contain [&>svg]:size-6"}
    >
      {typeof logo === "string" ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={logo} alt="" className="size-full object-contain p-1" />
      ) : (
        logo
      )}
    </div>
  )
}

/**
 * One app on the Integrations page: its logo and name with the action beside
 * them, and a short description underneath. The whole card opens the app; the
 * action handles its own clicks.
 */
const AppCard = React.forwardRef<HTMLDivElement, AppCardProps>(
  ({ logo, title, description, badges, connectedUsers, action, status, className, ...props }, ref) => {
    return (
      <div
        ref={ref}
        data-slot="app-card"
        className={cn(
          // The card surface the composer uses: a hairline edge that strengthens
          // on hover, with a soft top highlight in dark.
          "flex h-full min-h-[128px] flex-col gap-2.5 rounded-[12px] border border-[var(--puffle-border)] bg-card p-3.5 shadow-[var(--puffle-tile-shadow)] transition-[color,background-color,border-color,box-shadow] select-none hover:border-[var(--puffle-border-strong)] dark:border-[var(--puffle-border-subtle)] dark:hover:border-[var(--puffle-border-strong)]",
          className
        )}
        {...props}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <AppLogo logo={logo} />
            <div className="flex min-w-0 items-center gap-1.5">
              <h3 data-slot="app-card-title" className="truncate text-item-title text-puffle">
                {title}
              </h3>
              {connectedUsers && connectedUsers.length > 0 ? (
                <div data-slot="app-card-connected-users" className="flex shrink-0 items-center">
                  <ConnectedUserAvatars users={connectedUsers} />
                </div>
              ) : badges ? (
                <div data-slot="app-card-badges" className="flex shrink-0 items-center gap-1 text-puffle-muted">
                  {badges}
                </div>
              ) : null}
            </div>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>

        {description && (
          <p data-slot="app-card-description" className="line-clamp-2 text-body text-puffle-muted">
            {description}
          </p>
        )}

        {status && (
          <div data-slot="app-card-status" className="mt-auto flex justify-end">
            {status}
          </div>
        )}
      </div>
    )
  }
)

AppCard.displayName = "AppCard"

export { AppCard }
