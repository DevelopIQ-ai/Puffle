import type { ComponentProps, ReactNode } from "react"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { cn } from "@/lib/utils"

/**
 * Compact inline controls for sentence-style settings such as
 * "Every [Day] at [09:00]". Each one shares the same pill surface.
 */
export const pillClass =
  "inline-flex h-7 max-w-full items-center gap-1.5 rounded-[7px] border border-[#EAEAEA] bg-card px-2.5 text-body text-[#3F3F3F] transition-colors hover:bg-background focus-within:border-[#BDBDBD] focus-within:ring-2 focus-within:ring-[#3F3F3F]/10 dark:border-border dark:bg-background dark:text-foreground dark:hover:bg-muted/40 dark:focus-within:border-foreground/30 dark:focus-within:ring-foreground/10"

/** Icons inside pills and dropdown options share one size. */
const iconSlot = "flex shrink-0 items-center text-[#7A7979] dark:text-muted-foreground [&_img]:size-[15px] [&_svg]:size-[15px]"

export interface PillOption {
  value: string
  label: string
  /** Shown before the label in the pill and in the list. */
  icon?: ReactNode
  disabled?: boolean
}

export interface PillOptionGroup {
  label: string
  options: PillOption[]
}

export type PillSelectItem = PillOption | PillOptionGroup

function isGroup(item: PillSelectItem): item is PillOptionGroup {
  return "options" in item
}

export interface PillSelectProps {
  value: string
  onValueChange: (value: string) => void
  options: PillSelectItem[]
  /** Shown while nothing is chosen. */
  placeholder?: string
  /** Replaces the selected option in the pill, e.g. a short timezone offset. */
  display?: ReactNode
  /** Leading icon inside the pill, shown before the selected option. */
  icon?: ReactNode
  /** Renders only the icon, for a compact type switcher. */
  iconOnly?: boolean
  required?: boolean
  disabled?: boolean
  className?: string
  "aria-label": string
}

function OptionContent({ option }: { option: PillOption }) {
  return (
    <>
      {option.icon && <span className={iconSlot}>{option.icon}</span>}
      <span className="truncate">{option.label}</span>
    </>
  )
}

/**
 * A pill that opens the console's dropdown. The selected option, with its
 * icon, is shown in the pill; options can be grouped under headings.
 */
export function PillSelect({
  value,
  onValueChange,
  options,
  placeholder,
  display,
  icon,
  iconOnly = false,
  required,
  disabled,
  className,
  "aria-label": ariaLabel,
}: PillSelectProps) {
  return (
    // Radix places a hidden native select beside the trigger for form
    // validation, so the wrapper can show a required pill as invalid.
    <span
      data-slot="pill-select"
      className={cn(
        "relative inline-flex min-w-0 max-w-full rounded-[7px]",
        "has-[select:user-invalid]:ring-2 has-[select:user-invalid]:ring-destructive/20 [&:has(select:user-invalid)>button]:border-destructive",
        className,
      )}
    >
      <Select value={value} onValueChange={onValueChange} required={required} disabled={disabled}>
        <SelectTrigger
          aria-label={ariaLabel}
          className={cn(
            pillClass,
            "w-full cursor-pointer justify-start shadow-none data-placeholder:text-[#7A7979] dark:data-placeholder:text-muted-foreground [&>svg:last-child]:ml-auto [&>svg:last-child]:size-3.5 [&>svg:last-child]:text-[#7A7979]",
            iconOnly && "size-7 justify-center px-0 [&>svg:last-child]:hidden",
          )}
        >
          {icon && <span className={iconSlot}>{icon}</span>}
          {!iconOnly && (
            <span className="flex min-w-0 items-center truncate [&_[data-slot=select-value]]:flex [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:items-center [&_[data-slot=select-value]]:gap-1.5">
              <SelectValue placeholder={placeholder}>{display}</SelectValue>
            </span>
          )}
        </SelectTrigger>
        <SelectContent className="max-h-72 min-w-44">
          {options.map((item) =>
            isGroup(item) ? (
              <SelectGroup key={item.label}>
                <SelectLabel>{item.label}</SelectLabel>
                {item.options.map((option) => (
                  <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
                    <OptionContent option={option} />
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : (
              <SelectItem key={item.value} value={item.value} disabled={item.disabled}>
                <OptionContent option={item} />
              </SelectItem>
            ),
          )}
        </SelectContent>
      </Select>
    </span>
  )
}

export function PillInput({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      data-slot="pill-input"
      className={cn(
        pillClass,
        "outline-none placeholder:text-[#7A7979] user-invalid:border-destructive dark:placeholder:text-muted-foreground",
        className,
      )}
      {...props}
    />
  )
}

export function PillButton({ className, type = "button", ...props }: ComponentProps<"button">) {
  return (
    <button
      data-slot="pill-button"
      type={type}
      className={cn(pillClass, "cursor-pointer font-medium outline-none focus-visible:ring-2 disabled:opacity-50 [&_svg]:size-3.5", className)}
      {...props}
    />
  )
}

/** A muted connecting word between pills, e.g. "Every", "at", "in". */
export function PillText({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <span className={cn("text-body text-[#7A7979] dark:text-muted-foreground", className)}>
      {children}
    </span>
  )
}

/** A pill that names something fixed, such as a destination's service. */
export function PillTag({ icon, className, children }: { icon?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <span data-slot="pill-tag" className={cn(pillClass, "hover:bg-card dark:hover:bg-background", className)}>
      {icon && <span className={iconSlot}>{icon}</span>}
      {children}
    </span>
  )
}

export interface PillMenuItem {
  value: string
  label: string
  icon?: ReactNode
}

/** A pill button, such as "Add Trigger", that opens a short menu of choices. */
export function PillMenu({
  label,
  icon,
  items,
  onSelect,
  align = "start",
  busy = false,
  className,
}: {
  label: string
  icon?: ReactNode
  items: PillMenuItem[]
  onSelect: (value: string) => void
  /** Which edge of the button the menu lines up with. */
  align?: "start" | "end"
  /** Shows a spinner in place of the icon while the chosen item is being prepared. */
  busy?: boolean
  className?: string
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PillButton aria-busy={busy || undefined} className={className} disabled={busy}>
          {busy ? <Spinner aria-label={undefined} className="size-3.5" role="presentation" /> : icon}
          {label}
        </PillButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align}>
        {items.map((item) => (
          <DropdownMenuItem
            key={item.value}
            onSelect={() => onSelect(item.value)}
          >
            {/* Icons take the menu row's own size and colour; a logo is sized to match. */}
            {item.icon && <span className="flex shrink-0 items-center [&_img]:size-[15px]">{item.icon}</span>}
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
