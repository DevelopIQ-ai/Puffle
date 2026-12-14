"use client"

import { FilterIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"

export interface FilterMenuOption<Value extends string> {
  value: Value
  label: string
  /** How many records the choice holds, shown lighter after its label. */
  count?: number
}

export interface FilterMenuGroup<Value extends string> {
  /** What this group filters by, shown as the group's heading and read by screen readers. */
  label: string
  options: readonly FilterMenuOption<Value>[]
  value: Value
  onValueChange: (value: Value) => void
  /** The choice that filters nothing; the button shows a dot while another is picked. */
  defaultValue?: Value
}

/** One group of a FilterMenu, keeping its own value type at the call site. */
export function filterGroup<Value extends string>(group: FilterMenuGroup<Value>): FilterMenuGroup<string> {
  return { ...group, onValueChange: (value) => group.onValueChange(value as Value) }
}

/**
 * The console's one filter control: a filter icon that opens a menu of choices,
 * one group per thing it filters by. Used wherever a list can be narrowed, in
 * place of tabs or a row of toggles.
 */
/**
 * How the filter button sits: `outline` is a box of its own beside a list's
 * search; `inline` is a quiet icon inside the search field's end.
 */
const filterTriggerVariants = {
  outline: {
    button: "size-9 rounded-[8px] border border-border bg-background hover:bg-muted data-[state=open]:bg-muted dark:border-[var(--puffle-border-subtle)] dark:bg-[var(--puffle-field)] dark:hover:border-[var(--puffle-border-strong)] dark:data-[state=open]:border-[var(--puffle-border-strong)]",
    dot: "top-1.5 right-1.5",
  },
  inline: {
    button: "-mr-1.5 size-6 rounded-[6px] hover:bg-muted data-[state=open]:bg-muted",
    dot: "top-0.5 right-0.5",
  },
} as const

export function FilterMenu({
  label,
  groups,
  className,
  align = "end",
  variant = "outline",
}: {
  /** What the button does, for people who cannot see the icon. */
  label: string
  groups: readonly FilterMenuGroup<string>[]
  className?: string
  align?: "start" | "end"
  variant?: keyof typeof filterTriggerVariants
}) {
  const active = groups.some((group) => group.value !== (group.defaultValue ?? group.options[0]?.value))
  const look = filterTriggerVariants[variant]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          aria-label={label}
          className={cn(
            "relative inline-flex shrink-0 cursor-pointer items-center justify-center text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:text-foreground",
            look.button,
            className,
          )}
          type="button"
        >
          <FilterIcon aria-hidden="true" className="size-4" />
          {active && <span aria-hidden="true" className={cn("absolute size-1.5 rounded-full bg-[var(--accent)]", look.dot)} />}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="min-w-52">
        {groups.map((group) => (
          <DropdownMenuRadioGroup
            aria-label={group.label}
            key={group.label}
            onValueChange={group.onValueChange}
            value={group.value}
          >
            <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
            {group.options.map((option) => (
              <DropdownMenuRadioItem className="pr-8" key={option.value} value={option.value}>
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                {option.count !== undefined && <span className="tabular-nums text-muted-foreground">{option.count}</span>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
