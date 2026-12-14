"use client"

import type { ReactNode } from "react"
import { CheckIcon, LoaderIcon, XIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export type ConnectionOutcome = "connected" | "duplicate" | "failed"

/** How a connection ended: a round mark beside a title and a line under it. */
export function ConnectionStatus({ mark, tone = "neutral", title, detail, children }: {
  mark: ReactNode
  tone?: "neutral" | "success" | "danger"
  title: string
  detail?: ReactNode
  /** Something to act on under the line, such as a link. */
  children?: ReactNode
}) {
  return (
    <div className="flex items-start gap-3 py-1" role="status">
      <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-full [&>svg]:size-4",
        tone === "success" ? "bg-[var(--ok-soft)] text-[var(--puffle-success)]"
          : tone === "danger" ? "bg-red-50 text-[#EF4444] dark:bg-red-950/30"
            : "bg-[var(--puffle-chip)] text-puffle-muted")}>
        {mark}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5 pt-1.5">
        <span className="text-item-title text-puffle">{title}</span>
        {detail && <span className="text-body text-puffle-muted">{detail}</span>}
        {children && <div className="pt-1">{children}</div>}
      </div>
    </div>
  )
}

/** A connection under way: a small spinner beside what is happening, and anything to act on under it. */
export function ConnectProgress({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5 py-1" role="status">
      <LoaderIcon aria-hidden className="mt-px size-4 shrink-0 animate-spin text-puffle-muted" />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-body text-puffle">{text}</span>
        {children}
      </div>
    </div>
  )
}

/** How a connection attempt ended, drawn the same way whether the person signed in with the provider or pasted a key. */
export function ConnectionResult({ outcome, name }: { outcome: ConnectionOutcome; name: string }) {
  return (
    <ConnectionStatus
      mark={outcome === "failed" ? <XIcon aria-hidden /> : <CheckIcon aria-hidden />}
      tone={outcome === "connected" ? "success" : outcome === "failed" ? "danger" : "neutral"}
      title={outcome === "connected" ? `Connected ${name} successfully`
        : outcome === "duplicate" ? "You're already connected with this account"
          : "Authentication failed"}
      detail={outcome === "connected" ? `Puffle can now use ${name}.`
        : outcome === "duplicate" ? `To add another, sign in to ${name} with a different account.`
          : `${name} wasn't connected. Try again when you're ready.`}
    />
  )
}
