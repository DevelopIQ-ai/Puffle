import * as React from "react"
import { cva, type VariantProps } from "class-variance-authority"
import { Slot } from "radix-ui"
import { cn } from "@/lib/utils"

const pillLabelVariants = cva(
  "inline-flex items-center justify-center rounded-full border px-2.5 py-[2px] text-chip select-none shrink-0 transition-colors bg-transparent",
  {
    variants: {
      variant: {
        neutral:
          "border-[#EAEAEA] dark:border-border text-[#7A7979] dark:text-muted-foreground",
        success:
          "border-[#EAEAEA] dark:border-border text-[#16A34A] dark:text-emerald-400 font-medium",
        blue:
          "border-[#EAEAEA] dark:border-border text-[#262626] dark:text-foreground font-medium",
        recommended:
          "border-[#D0D0D0] dark:border-border text-[#262626] dark:text-foreground",
        outline:
          "border-[#D0D0D0] dark:border-border text-[#7A7979] dark:text-muted-foreground",
        /** A setup reward amount, such as "$1.00", struck through once collected. */
        reward:
          "h-[22px] rounded-[var(--puffle-radius-sm)] border-[var(--puffle-border-strong)] px-1.5 py-0 text-caption text-[var(--puffle-success-text)]",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  }
)

export interface PillLabelProps
  extends React.ComponentProps<"span">,
    VariantProps<typeof pillLabelVariants> {
  asChild?: boolean
}

export function PillLabel({
  className,
  variant,
  asChild = false,
  ...props
}: PillLabelProps) {
  const Comp = asChild ? Slot.Root : "span"
  return (
    <Comp
      data-slot="pill-label"
      className={cn(pillLabelVariants({ variant }), className)}
      {...props}
    />
  )
}
