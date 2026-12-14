"use client"

import * as React from "react"
import { cn } from "@/lib/utils"
import { AppLogo } from "@/components/ui/app-card"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"

export interface AppRowProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title"> {
  /** The app's logo, shown on its own at 30px. A string is an image URL. */
  logo: React.ReactNode
  /** The app's name, e.g. "Linear". */
  title: React.ReactNode
  /** One line on what the app does, cut off where it runs out of room. */
  description?: React.ReactNode
  /** A short mark beside the name, such as "Needs attention". */
  status?: React.ReactNode
  /** The row's one action on the right: "Connect", "Manage", "Reconnect". */
  action?: React.ReactNode
}

/**
 * One app in a catalog list: logo, name and a line of description, with its
 * action on the right. The whole row opens the app; the action handles its
 * own clicks. Resting the pointer on a cut-off description shows it whole
 * above the row.
 */
const AppRow = React.forwardRef<HTMLDivElement, AppRowProps>(
  ({ logo, title, description, status, action, className, ...props }, ref) => {
    const descriptionRef = React.useRef<HTMLParagraphElement>(null)
    const [hintOpen, setHintOpen] = React.useState(false)
    const cutOff = () => {
      const element = descriptionRef.current
      return element !== null && element.scrollWidth > element.clientWidth + 1
    }
    const text = typeof description === "string" ? description : null
    // The hint waits for the pointer to rest on the description, so passing over a list stays quiet.
    const hintTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const hideHint = () => {
      if (hintTimer.current !== null) clearTimeout(hintTimer.current)
      hintTimer.current = null
      setHintOpen(false)
    }
    const showHintSoon = () => {
      hideHint()
      if (text && cutOff()) hintTimer.current = setTimeout(() => setHintOpen(true), 500)
    }
    React.useEffect(() => () => { if (hintTimer.current !== null) clearTimeout(hintTimer.current) }, [])

    return (
      <TooltipProvider>
        <Tooltip open={hintOpen && text !== null}>
          <TooltipTrigger asChild>
            <div
              ref={ref}
              data-slot="app-row"
              className={cn(
                "flex min-w-0 select-none items-center gap-3 rounded-[10px] px-2.5 py-2.5 transition-colors hover:bg-tray/60",
                className
              )}
              {...props}
            >
              <AppLogo logo={logo} bare />
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <h3 data-slot="app-row-title" className="truncate text-item-title text-puffle">
                    {title}
                  </h3>
                  {status && <div data-slot="app-row-status" className="shrink-0">{status}</div>}
                </div>
                {description && (
                  <p ref={descriptionRef} data-slot="app-row-description" className="truncate text-body text-puffle-muted"
                    onPointerEnter={showHintSoon} onPointerLeave={hideHint}>
                    {description}
                  </p>
                )}
              </div>
              {action && <div className="shrink-0">{action}</div>}
            </div>
          </TooltipTrigger>
          <TooltipContent className="max-w-xs text-caption" side="top" align="start" alignOffset={54} sideOffset={2}>
            {text}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    )
  }
)

AppRow.displayName = "AppRow"

export { AppRow }
