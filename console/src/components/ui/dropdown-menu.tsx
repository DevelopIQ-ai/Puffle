"use client"

import * as React from "react"
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"
import { CheckIcon, ChevronRightIcon } from "@/components/ui/icons"

/*
 * The console's one menu. Every dropdown, every select's list and every "..."
 * is drawn from these, so they all read the same: the popover surface with a
 * theme border, 32px rows, a 15px icon 10px before its label in the label's own
 * colour, the chip fill under the row you are on, and red for what removes
 * something. Callers set only layout, such as a width.
 */

/** The panel a menu's rows sit on. */
/** A small, soft shadow under the bottom edge only. */
export const menuShadowClass =
  "shadow-[0_6px_10px_-6px_rgb(0_0_0/0.14)] dark:shadow-[0_6px_10px_-6px_rgb(0_0_0/0.6)]"

export const menuSurfaceClass = cn(
  "flex flex-col gap-0.5 rounded-lg border border-border bg-popover p-1 text-popover-foreground dark:border-[var(--puffle-border-strong)] dark:bg-[var(--puffle-menu)]",
  menuShadowClass
)

/** A panel opened by hovering slides in from the side it opens toward. */
export const hoverPanelMotionClass =
  "duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:duration-100"

/** How the menu panel opens and closes. */
export const menuMotionClass =
  "duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"

/** One row: icon, label, and anything on its right. */
export const menuItemClass =
  "relative flex h-8 w-full min-w-0 shrink-0 cursor-pointer items-center gap-2.5 rounded-md px-2 text-left text-body whitespace-nowrap text-popover-foreground outline-hidden select-none transition-colors data-highlighted:bg-chip-fill dark:data-highlighted:bg-[var(--puffle-row-active)] data-highlighted:text-neutral-900 dark:data-highlighted:text-neutral-100 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-[15px] [&_svg]:shrink-0 [&_svg]:text-current data-[variant=destructive]:text-red-600 dark:data-[variant=destructive]:text-red-400 data-[variant=destructive]:data-highlighted:text-red-600 dark:data-[variant=destructive]:data-highlighted:text-red-400"

/** A quiet heading over a group of rows. */
export const menuLabelClass = "px-2 pt-1.5 pb-1 text-caption text-muted-foreground"

/** The rule between groups of rows. */
export const menuSeparatorClass = "-mx-1 my-1 h-px shrink-0 bg-border"

/** Where a checkable row shows that it is the one chosen. */
export const menuIndicatorClass = "pointer-events-none absolute right-2 flex items-center justify-center"

/**
 * Runs a menu choice once the menu has closed rather than while it closes. A
 * choice that opens a dialog, an inline field or another page keeps the focus
 * it gives, instead of the menu handing focus back to its button after it.
 * Wrap the choice in `later` and pass `onCloseAutoFocus` to the content.
 */
function useAfterMenuClose() {
  const pending = React.useRef<(() => void) | null>(null)
  const later = React.useCallback((action: () => void) => () => {
    pending.current = action
  }, [])
  const onCloseAutoFocus = React.useCallback((event: Event) => {
    const action = pending.current
    if (action === null) return
    pending.current = null
    event.preventDefault()
    action()
  }, [])
  return { later, onCloseAutoFocus }
}

function DropdownMenu({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Root>) {
  return <DropdownMenuPrimitive.Root data-slot="dropdown-menu" {...props} />
}

function DropdownMenuPortal({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Portal>) {
  return (
    <DropdownMenuPrimitive.Portal data-slot="dropdown-menu-portal" {...props} />
  )
}

function DropdownMenuTrigger({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Trigger>) {
  return (
    <DropdownMenuPrimitive.Trigger
      data-slot="dropdown-menu-trigger"
      {...props}
    />
  )
}

function DropdownMenuContent({
  className,
  align = "start",
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Content>) {
  return (
    <DropdownMenuPrimitive.Portal>
      <DropdownMenuPrimitive.Content
        data-slot="dropdown-menu-content"
        sideOffset={sideOffset}
        align={align}
        className={cn(
          "z-50 max-h-(--radix-dropdown-menu-content-available-height) min-w-[180px] origin-(--radix-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto data-[state=closed]:overflow-hidden",
          menuSurfaceClass,
          menuMotionClass,
          className
        )}
        {...props}
      />
    </DropdownMenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Group>) {
  return (
    <DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Item> & {
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <DropdownMenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      className={cn("group/dropdown-menu-item data-inset:pl-[33px]", menuItemClass, className)}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.CheckboxItem> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      data-inset={inset}
      className={cn("pr-8 data-inset:pl-[33px]", menuItemClass, className)}
      checked={checked}
      {...props}
    >
      <span
        className={menuIndicatorClass}
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon
          />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioGroup>) {
  return (
    <DropdownMenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.RadioItem> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      data-inset={inset}
      className={cn("pr-8 data-inset:pl-[33px]", menuItemClass, className)}
      {...props}
    >
      <span
        className={menuIndicatorClass}
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <DropdownMenuPrimitive.ItemIndicator>
          <CheckIcon
          />
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </DropdownMenuPrimitive.RadioItem>
  )
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Label> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.Label
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "data-inset:pl-[33px]",
        menuLabelClass,
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Separator>) {
  return (
    <DropdownMenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn(menuSeparatorClass, className)}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-caption text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

function DropdownMenuSub({
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.Sub>) {
  return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubTrigger> & {
  inset?: boolean
}) {
  return (
    <DropdownMenuPrimitive.SubTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn("data-inset:pl-[33px] data-open:bg-chip-fill dark:data-open:bg-[var(--puffle-row-active)]", menuItemClass, className)}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </DropdownMenuPrimitive.SubTrigger>
  )
}

function DropdownMenuSubContent({
  className,
  // Clears the parent menu's padding and border, and lines the first row up with its trigger.
  sideOffset = 7,
  alignOffset = -5,
  ...props
}: React.ComponentProps<typeof DropdownMenuPrimitive.SubContent>) {
  return (
    <DropdownMenuPrimitive.SubContent
      data-slot="dropdown-menu-sub-content"
      sideOffset={sideOffset}
      alignOffset={alignOffset}
      className={cn(
        "z-50 min-w-[160px] origin-(--radix-dropdown-menu-content-transform-origin) overflow-hidden",
        menuSurfaceClass,
        hoverPanelMotionClass,
        className
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  useAfterMenuClose,
}
