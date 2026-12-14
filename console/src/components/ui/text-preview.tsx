import { formButtonClass } from "@/components/ui/form-control"
import { cn } from "@/lib/utils"

/**
 * Long text shown as a fixed block with the action that opens it for editing,
 * so a pane stays the same height however much text there is.
 */
export function TextPreview({
  text,
  empty,
  action,
  onAction,
  className,
}: {
  text: string
  empty: string
  action: string
  onAction: () => void
  className?: string
}) {
  return (
    <div
      data-slot="text-preview"
      className={cn(
        "relative h-44 overflow-hidden rounded-[10px] border border-[#EAEAEA] bg-background p-3 dark:border-border dark:bg-muted/30",
        className,
      )}
    >
      <p className="whitespace-pre-wrap text-body text-[#7A7979] dark:text-muted-foreground">
        {text || empty}
      </p>
      <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-b from-background/10 to-background/90">
        <button className={formButtonClass} onClick={onAction} type="button">
          {action}
        </button>
      </div>
    </div>
  )
}
