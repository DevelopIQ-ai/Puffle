"use client"

import * as React from "react"
import { Slot } from "radix-ui"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"
import { Spinner } from "./spinner"

const contrastButtonVariants = cva(
  "inline-flex shrink-0 items-center justify-center select-none text-action whitespace-nowrap transition-all duration-150 outline-none active:scale-[0.98] disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-[#343434] dark:focus-visible:ring-white dark:focus-visible:ring-offset-background",
  {
    variants: {
      variant: {
        /**
         * Primary contrast style:
         * Light Mode: bg #FFFFFF, text #343434
         * Dark Mode:  bg #1f1f1f, text #dddddd (the Puffle dark palette)
         */
        default:
          "bg-card text-[#343434] border border-[#E5E5E5] shadow-xs hover:bg-muted hover:border-[#D4D4D8] active:bg-tray dark:bg-[var(--puffle-chip)] dark:text-[color:var(--puffle-text)] dark:border-transparent dark:hover:bg-[var(--puffle-control)] dark:active:bg-[var(--puffle-chip)] dark:shadow-none",
        /**
         * Inverted contrast style:
         * Light Mode: bg #343434, text #FFFFFF
         * Dark Mode:  bg #FFFFFF, text #343434
         */
        inverted:
          "bg-puffle-fill text-puffle-on-fill border border-transparent shadow-xs hover:bg-puffle-fill/85 active:bg-puffle-fill/75",
      },
      size: {
        sm: "h-8 px-3 rounded-[8px] gap-2 [&_svg]:size-3.5",
        default: "h-10 px-4 rounded-[10px] gap-2.5 [&_svg]:size-4",
        md: "h-10 px-4 rounded-[10px] gap-2.5 [&_svg]:size-4",
        lg: "h-12 px-5 rounded-[12px] gap-3 [&_svg]:size-5",
        xl: "h-14 px-6 rounded-[14px] gap-3.5 [&_svg]:size-5",
        icon: "size-10 rounded-[10px] p-0 [&_svg]:size-4",
        "icon-sm": "size-8 rounded-[8px] p-0 [&_svg]:size-3.5",
        "icon-lg": "size-12 rounded-[12px] p-0 [&_svg]:size-5",
      },
      fullWidth: {
        true: "w-full",
        false: "w-auto",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
      fullWidth: false,
    },
  }
)

export interface ContrastButtonProps
  extends React.ComponentProps<"button">,
    VariantProps<typeof contrastButtonVariants> {
  /** Optional element to render on the left (e.g. GitHub icon) */
  icon?: React.ReactNode
  /** Optional element to render on the right */
  rightIcon?: React.ReactNode
  /** Whether the button is in a loading state */
  loading?: boolean
  /** Custom text to show when loading */
  loadingText?: string
  /** Polymorphic slot support */
  asChild?: boolean
}

const ContrastButton = React.forwardRef<HTMLButtonElement, ContrastButtonProps>(
  (
    {
      className,
      variant,
      size,
      fullWidth,
      icon,
      rightIcon,
      loading = false,
      loadingText,
      disabled,
      asChild = false,
      children,
      ...props
    },
    ref
  ) => {
    const Comp = asChild ? Slot.Root : "button"

    return (
      <Comp
        ref={ref}
        data-slot="contrast-button"
        disabled={disabled || loading}
        aria-busy={loading}
        className={cn(
          contrastButtonVariants({ variant, size, fullWidth }),
          className
        )}
        {...props}
      >
        {loading ? (
          <>
            <Spinner className="size-4 animate-spin shrink-0 text-current" />
            <span>{loadingText || children}</span>
          </>
        ) : (
          <>
            {icon && (
              <span className="shrink-0 flex items-center justify-center">
                {icon}
              </span>
            )}
            {children && <span>{children}</span>}
            {rightIcon && (
              <span className="shrink-0 flex items-center justify-center">
                {rightIcon}
              </span>
            )}
          </>
        )}
      </Comp>
    )
  }
)

ContrastButton.displayName = "ContrastButton"

export { ContrastButton, contrastButtonVariants }
