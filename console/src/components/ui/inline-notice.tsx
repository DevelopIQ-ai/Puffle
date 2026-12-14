import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

const TONES = {
  info: {
    surface: "bg-[var(--puffle-chip)] dark:bg-muted/60",
    icon: "text-muted-foreground",
  },
} as const

export interface InlineNoticeProps {
  icon?: ReactNode
  /** An action on the right, such as a button. */
  action?: ReactNode
  tone?: keyof typeof TONES
  className?: string
  children: ReactNode
}

/** A soft, full-width strip that points someone at a related action. */
export function InlineNotice({ icon, action, tone = "info", className, children }: InlineNoticeProps) {
  const colors = TONES[tone]
  return (
    <div
      data-slot="inline-notice"
      className={cn("flex items-center gap-3 rounded-[10px] px-4 py-2.5", colors.surface, className)}
    >
      {icon && <span className={cn("flex shrink-0 [&_svg]:size-4", colors.icon)}>{icon}</span>}
      <p className="min-w-0 flex-1 text-body text-[#3F3F3F] dark:text-foreground">{children}</p>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}
