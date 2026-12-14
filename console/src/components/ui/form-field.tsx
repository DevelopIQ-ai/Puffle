import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

export interface FormFieldProps {
  label: ReactNode
  /** A short secondary note after the label, shown as "· note". */
  hint?: ReactNode
  description?: ReactNode
  /** Id of the control the label names, when there is a single one. */
  htmlFor?: string
  /** Optional control aligned with the label, such as a switch or a button. */
  action?: ReactNode
  className?: string
  children?: ReactNode
}

/** A label, an optional description, and the control or controls it names. */
export function FormField({ label, hint, description, htmlFor, action, className, children }: FormFieldProps) {
  const Label = htmlFor ? "label" : "h3"
  return (
    <div data-slot="form-field" className={cn("space-y-1.5", className)}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Label
            htmlFor={htmlFor}
            className="block text-item-title text-[#3F3F3F] dark:text-foreground"
          >
            {label}
            {hint && (
              <span className="ml-1.5 text-body text-[#7A7979] dark:text-muted-foreground">
                · {hint}
              </span>
            )}
          </Label>
          {description && (
            <p className="mt-0.5 text-body text-[#7A7979] dark:text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      {children}
    </div>
  )
}
