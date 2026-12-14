"use client"

import type { IconComponent } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export interface FilterSelectOption<Value extends string> {
  value: Value
  label: string
}

export interface FilterSelectProps<Value extends string> {
  /** What the list is filtered by, for people who cannot see the mark. */
  label: string
  /** An optional mark that says what this filters, drawn before the choice. */
  icon?: IconComponent
  options: readonly FilterSelectOption<Value>[]
  value: Value
  onValueChange: (value: Value) => void
  className?: string
}

/** A toolbar filter: the current choice, opening a list of the rest. */
export function FilterSelect<Value extends string>({
  label,
  icon: Icon,
  options,
  value,
  onValueChange,
  className,
}: FilterSelectProps<Value>) {
  return (
    <Select onValueChange={(next) => onValueChange(next as Value)} value={value}>
      <SelectTrigger
        aria-label={label}
        className={cn(
          "h-[36px] w-auto shrink-0 gap-2 rounded-[8px] border border-border bg-background px-3 text-body text-muted-foreground shadow-none transition-colors hover:bg-muted dark:border-[var(--puffle-border-subtle)] dark:bg-[var(--puffle-field)] dark:hover:bg-[var(--puffle-field)]",
          className
        )}
      >
        {Icon && <Icon aria-hidden="true" className="size-[18px] shrink-0 text-muted-foreground" />}
        {/* Every label sits hidden in the same cell as the chosen one, so the
            control is always as wide as its longest option and never resizes
            when a shorter one is picked. */}
        <span className="grid text-left">
          {options.map((option) => (
            <span aria-hidden="true" className="invisible col-start-1 row-start-1 whitespace-nowrap" key={option.value}>
              {option.label}
            </span>
          ))}
          <span className="col-start-1 row-start-1 whitespace-nowrap">
            <SelectValue />
          </span>
        </span>
      </SelectTrigger>
      <SelectContent className="min-w-44">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
