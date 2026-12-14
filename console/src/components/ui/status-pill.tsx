import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

export type StatusPillTone = "neutral" | "positive" | "negative" | "warning"

/**
 * The shape every status pill shares: a small filled chip, as wide as its
 * word, so a state reads at a glance without a box drawn around it.
 */
const pillShape =
  "inline-flex h-[22px] items-center justify-center rounded-full px-2.5 text-chip whitespace-nowrap"

/**
 * Each state's own tint behind its own colour, written out: this pill is also
 * used where console.css and its --ok-* tokens are not loaded.
 */
const pillTone: Record<StatusPillTone, string> = {
  positive: "bg-[#0F7938]/10 dark:bg-[#63D99A]/15",
  neutral: "bg-[#5F5F5F]/10 dark:bg-white/10",
  // The console danger red (--danger), for a state that failed.
  negative: "bg-[#B42318]/10 dark:bg-[#FF6B6B]/15",
  // Attention yellow in both themes; a darker yellow on light keeps the word
  // readable without turning it into an orange that reads as a failure.
  warning: "bg-[#F5C400]/20 dark:bg-[#F5A524]/15",
}

/** Each state's text colour. */
export const statusToneText: Record<StatusPillTone, string> = {
  positive: "text-[#0F7938] dark:text-[#63D99A]",
  neutral: "text-[#5F5F5F] dark:text-neutral-300",
  negative: "text-[#B42318] dark:text-[#FF6B6B]",
  warning: "text-[#8A6100] dark:text-[#F5A524]",
}

/** A small pill stating a state, such as Enabled or Disabled. */
export function StatusPill({
  children,
  tone = "neutral",
  className,
}: {
  children: ReactNode
  /** "positive" for a state that is on and working, in the console's ok colour; "negative" for one that failed. */
  tone?: StatusPillTone
  className?: string
}) {
  return (
    <span
      data-slot="status-pill"
      data-tone={tone}
      className={cn(pillShape, pillTone[tone], statusToneText[tone], className)}
    >
      {children}
    </span>
  )
}
