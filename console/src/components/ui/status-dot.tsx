import { cn } from "@/lib/utils"

export type StatusDotTone = "success" | "warning" | "danger" | "accent" | "muted"

const TONE: Record<StatusDotTone, string> = {
  success: "text-[var(--puffle-success)]",
  warning: "text-[#F59E0B]",
  danger: "text-[#EF4444]",
  accent: "text-foreground",
  muted: "text-[var(--puffle-border-strong)]",
}

/**
 * The console's one status dot, drawn the same way as the recent-chat dots in
 * the sidebar: a 6px box holding a filled circle. Use it beside a status word
 * such as "Connected" so every status in the console reads alike.
 */
export function StatusDot({ tone, className }: { tone: StatusDotTone; className?: string }) {
  return (
    <svg aria-hidden className={cn("size-[6px] shrink-0", TONE[tone], className)} viewBox="0 0 6 6">
      <circle cx="3" cy="3" r="2.5" fill="currentColor" />
    </svg>
  )
}
