import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"

/**
 * A square, quiet button holding one icon, such as remove or copy. It states
 * its purpose with `aria-label`, since it has no text of its own.
 */
export function IconButton({
  className,
  size = "default",
  type = "button",
  ...props
}: ComponentProps<"button"> & { size?: "default" | "sm" }) {
  return (
    <button
      data-slot="icon-button"
      type={type}
      className={cn(
        "inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-[#9A9A9A] transition-colors",
        "hover:bg-muted hover:text-[#3F3F3F] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#3F3F3F]/15",
        "disabled:cursor-default disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground",
        size === "sm" ? "size-5 rounded-[5px] [&_svg]:size-3.5" : "size-7 [&_svg]:size-3.5",
        className,
      )}
      {...props}
    />
  )
}
