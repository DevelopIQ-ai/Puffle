import { cn } from "@/lib/utils"

export interface SegmentedOption<T extends string> {
  value: T
  label?: string
}

/**
 * A short, fixed set of choices shown side by side, one of them on: the status
 * filter on the automations list, the category filter in the directory.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  className,
}: {
  options: readonly (T | SegmentedOption<T>)[]
  value: T
  onChange: (value: T) => void
  label: string
  className?: string
}) {
  return (
    <div
      aria-label={label}
      className={cn(
        "inline-flex h-[36px] max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-[8px] border border-[#E9E9E9] bg-background p-[3px] [scrollbar-width:none] dark:border-border [&::-webkit-scrollbar]:hidden",
        className,
      )}
      data-slot="segmented-control"
      role="group"
    >
      {options.map((option) => {
        const item = (typeof option === "string" ? { value: option } : option) as SegmentedOption<T>
        return (
          <button
            aria-pressed={value === item.value}
            className={cn(
              "h-full shrink-0 cursor-pointer rounded-[6px] px-3 text-body capitalize transition-colors",
              value === item.value
                ? "bg-tray font-medium text-foreground dark:bg-[var(--puffle-surface)]"
                : "text-[#7A7979] hover:text-foreground dark:text-muted-foreground",
            )}
            key={item.value}
            onClick={() => onChange(item.value)}
            type="button"
          >
            {/* A zero-height medium-weight copy of the label, drawn by CSS
                rather than written into the page, holds the width, so turning
                a segment on never nudges the ones beside it. */}
            <span
              className="inline-flex flex-col after:invisible after:h-0 after:overflow-hidden after:font-medium after:content-[attr(data-label)]"
              data-label={item.label ?? item.value}
            >
              {item.label ?? item.value}
            </span>
          </button>
        )
      })}
    </div>
  )
}
