"use client"

import { cn } from "@/lib/utils"

export interface FilterTab<Value extends string> {
  value: Value
  label: string
  /** How many records the tab holds, shown lighter after its label. */
  count?: number
}

export interface FilterTabsProps<Value extends string> {
  label: string
  options: readonly FilterTab<Value>[]
  value: Value
  onValueChange: (value: Value) => void
  className?: string
}

export function FilterTabs<Value extends string>({
  label,
  options,
  value,
  onValueChange,
  className,
}: FilterTabsProps<Value>) {
  return (
    <div
      data-slot="filter-tabs"
      role="group"
      aria-label={label}
      className={cn("flex flex-wrap items-center gap-1", className)}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          onClick={() => onValueChange(option.value)}
          className={cn(
            "flex h-[34px] cursor-pointer select-none items-center justify-center rounded-[8px] px-3 text-action transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
            value === option.value
              ? "!bg-tray text-puffle dark:!bg-[var(--puffle-field)] dark:text-puffle-muted"
              : "!bg-transparent text-puffle-muted hover:text-puffle hover:!bg-tray/50 dark:hover:text-foreground"
          )}
        >
          {option.label}
          {option.count !== undefined && (
            <span className="ml-1.5 tabular-nums text-puffle-muted">{option.count}</span>
          )}
        </button>
      ))}
    </div>
  )
}
