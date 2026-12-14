import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

const cardGroupVariants = cva(
  "w-full rounded-[9px] p-2.5 transition-colors",
  {
    variants: {
      variant: {
        default: "bg-tray border border-transparent shadow-[var(--puffle-tray-shadow)] dark:border-0",
        subtle: "bg-card border border-border/40",
        surface: "bg-card border border-border shadow-xs",
        ghost: "bg-transparent p-0",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
)

const gridVariants = cva("w-full", {
  variants: {
    layout: {
      grid: "grid",
      stack: "flex flex-col",
      flex: "flex flex-wrap",
      none: "block",
    },
    columns: {
      1: "grid-cols-1",
      2: "grid-cols-1 sm:grid-cols-2",
      3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
      4: "grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4",
      auto: "grid-cols-[repeat(auto-fill,minmax(200px,1fr))]",
    },
    gap: {
      none: "gap-0",
      sm: "gap-1.5",
      md: "gap-2 sm:gap-2",
      lg: "gap-3",
    },
  },
  defaultVariants: {
    layout: "grid",
    columns: 3,
    gap: "md",
  },
})

export interface CardGroupProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "title">,
    VariantProps<typeof cardGroupVariants> {
  /** The section/card title (e.g. 'Popular') */
  title?: React.ReactNode
  /** Optional subtitle or description below the title */
  subtitle?: React.ReactNode
  /** Optional action slot on the right side of the header */
  action?: React.ReactNode
  /** Display layout for child components: 'grid' (default) | 'stack' | 'flex' | 'none' */
  layout?: "grid" | "stack" | "flex" | "none"
  /** Number of columns when layout='grid' (default: 3) */
  columns?: 1 | 2 | 3 | 4 | "auto"
  /** Spacing between items (default: 'md') */
  gap?: "none" | "sm" | "md" | "lg"
  /** Additional classes for the header container */
  headerClassName?: string
  /** Additional classes for the title */
  titleClassName?: string
  /** Additional classes for the content wrapper */
  contentClassName?: string
}

const CardGroup = React.forwardRef<HTMLDivElement, CardGroupProps>(
  (
    {
      title,
      subtitle,
      action,
      layout = "grid",
      columns = 3,
      gap = "md",
      variant,
      className,
      headerClassName,
      titleClassName,
      contentClassName,
      children,
      ...props
    },
    ref
  ) => {
    const hasHeader = Boolean(title || subtitle || action)

    return (
      <section
        ref={ref}
        data-slot="card-group"
        className={cn(cardGroupVariants({ variant }), className)}
        {...props}
      >
        {hasHeader && (
          <div
            data-slot="card-group-header"
            className={cn(
              "flex items-start justify-between gap-3 pt-0.5 mb-1.5 px-0.5",
              headerClassName
            )}
          >
            <div className="space-y-0.5">
              {title && (
                <h2
                  data-slot="card-group-title"
                  className={cn(
                    "text-section-title text-puffle",
                    titleClassName
                  )}
                >
                  {title}
                </h2>
              )}
              {subtitle && (
                <p
                  data-slot="card-group-subtitle"
                  className="text-body text-puffle-muted"
                >
                  {subtitle}
                </p>
              )}
            </div>
            {action && (
              <div data-slot="card-group-action" className="shrink-0">
                {action}
              </div>
            )}
          </div>
        )}

        <div
          data-slot="card-group-content"
          className={cn(
            gridVariants({
              layout,
              columns: layout === "grid" ? columns : undefined,
              gap,
            }),
            contentClassName
          )}
        >
          {children}
        </div>
      </section>
    )
  }
)

CardGroup.displayName = "CardGroup"

export { CardGroup, cardGroupVariants }
