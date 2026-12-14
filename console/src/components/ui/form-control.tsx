import type { ComponentProps } from "react"
import { buttonBase, buttonSizes, buttonVariants } from "@/components/ui/action-button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"

/** The bordered surface shared by every free-text control in a form. */
export const formControlClass =
  "w-full rounded-[10px] border border-[#EAEAEA] bg-card px-3 text-body text-[#3F3F3F] outline-none transition-colors placeholder:text-[#7A7979] hover:border-[#DCDCDC] focus-visible:border-[#BDBDBD] focus-visible:ring-2 focus-visible:ring-[#3F3F3F]/10 disabled:cursor-default disabled:opacity-50 user-invalid:border-destructive dark:border-border dark:bg-background dark:text-foreground dark:placeholder:text-muted-foreground dark:hover:border-foreground/20 dark:focus-visible:border-foreground/30 dark:focus-visible:ring-foreground/10"

/** Everything a form button is before it picks a variant. */
const formButtonShell = cn(
  buttonBase,
  buttonSizes.sm,
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3F3F3F]/15 disabled:cursor-default dark:focus-visible:ring-foreground/20",
)

/**
 * A form's buttons are the console's buttons. These two are the same outline
 * and primary `ActionButton` draws, kept as class strings for the places that
 * put them on a `<button>` of their own rather than on the component.
 *
 * They are alternatives, not layers: the outline variant carries dark-mode
 * colours behind a `dark:` variant, and a `dark:` rule outranks the plain one
 * the primary variant sets, so stacking primary on top of outline left the
 * filled button with muted text on a light fill in dark mode and nothing to
 * read. Pass one or the other.
 */
export const formButtonClass = cn(formButtonShell, buttonVariants.outline)

/** An action on a form that destroys something, like Delete. Use instead of `formButtonClass`, never with it. */
export const formDangerButtonClass = cn(formButtonShell, buttonVariants.danger)

/** The form's main action. Use instead of `formButtonClass`, never with it. */
export const formPrimaryButtonClass = cn(formButtonShell, buttonVariants.primary, "border border-transparent")

export function FormInput({ className, ...props }: ComponentProps<"input">) {
  return <input data-slot="form-input" className={cn(formControlClass, "h-9", className)} {...props} />
}

export interface FormSelectOption<T extends string = string> {
  value: T
  label: string
}

/**
 * A full-width field that opens the console's dropdown. It hands back the
 * option's own value, so a caller with a union of values gets that union.
 */
export function FormSelect<T extends string>({
  value,
  onValueChange,
  options,
  placeholder,
  disabled,
  id,
  className,
  "aria-label": ariaLabel,
}: {
  value: T
  onValueChange: (value: T) => void
  options: readonly FormSelectOption<T>[]
  placeholder?: string
  disabled?: boolean
  id?: string
  className?: string
  "aria-label"?: string
}) {
  return (
    <Select
      disabled={disabled}
      onValueChange={(next) => {
        const option = options.find((candidate) => candidate.value === next)
        if (option !== undefined) onValueChange(option.value)
      }}
      value={value}
    >
      <SelectTrigger
        aria-label={ariaLabel}
        className={cn(formControlClass, "h-9 w-full cursor-pointer shadow-none [&>svg:last-child]:text-[#7A7979]", className)}
        id={id}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent className="max-h-72">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function FormSwitch({
  checked,
  onCheckedChange,
  className,
  ...props
}: Omit<ComponentProps<"button">, "onChange"> & { checked: boolean; onCheckedChange: (checked: boolean) => void }) {
  return (
    <button
      aria-checked={checked}
      className={cn(
        "relative h-5 w-9 shrink-0 cursor-pointer rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3F3F3F]/20 disabled:opacity-50",
        checked ? "bg-[var(--puffle-fill)]" : "bg-tray dark:bg-muted-foreground/30",
        className,
      )}
      onClick={() => onCheckedChange(!checked)}
      role="switch"
      type="button"
      {...props}
    >
      <span
        className={cn(
          "absolute left-0.5 top-0.5 size-4 rounded-full bg-card shadow-sm transition-transform dark:bg-background",
          checked && "translate-x-4",
        )}
      />
    </button>
  )
}

export function FormTextarea({ className, ...props }: ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="form-textarea"
      className={cn(formControlClass, "min-h-24 resize-y py-2.5 leading-5", className)}
      {...props}
    />
  )
}
