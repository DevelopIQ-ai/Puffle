import type { ReactNode } from "react"
import { FieldLabel, MutedText } from "@/components/ui/typography"
import { cn } from "@/lib/utils"

/** Nothing to show yet, said in one place: an icon, a line, and what to do. */
export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn("flex flex-col items-center gap-3 p-16 text-center", className)}
    >
      {icon && <span className="text-[#7A7979] dark:text-muted-foreground [&_svg]:size-7">{icon}</span>}
      <FieldLabel as="h2">{title}</FieldLabel>
      {description && <MutedText className="max-w-sm">{description}</MutedText>}
      {action}
    </div>
  )
}
