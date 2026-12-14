"use client"

import * as React from "react"
import {
  ChevronDownIcon,
  InfoIcon,
  PlusIcon,
  RefreshIcon,
  SlidersIcon,
  type IconComponent
} from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { buttonBase, buttonSizes, buttonVariants } from "@/components/ui/action-button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Hint } from "@/components/ui/hint"
import { warningText } from "@/components/ui/warning-tone"

/**
 * The icons a card's action can show in place of its words. The words move to
 * the hover hint, and the accessible name stays what it was.
 */
const CARD_ACTION_ICONS = {
  connect: { Icon: PlusIcon },
  manage: { Icon: SlidersIcon },
  reconnect: { Icon: RefreshIcon, className: warningText },
  details: { Icon: InfoIcon },
} satisfies Record<string, { Icon: IconComponent; className?: string }>

export type CardActionIcon = keyof typeof CARD_ACTION_ICONS

/** One way to connect an app, such as "Connect for me" for your own account. */
export interface ConnectChoice {
  /** Stable identity when multiple accounts share a display label. */
  id?: string
  /** What the menu shows. */
  label: string
  /** The accessible name, when the label alone would be unclear. */
  name?: string
  run: () => void
}

/** The grey pill a card's action sits in: "Connect", "Connected", "Details". */
/** A card's own action, from the console's buttons, kept as a class string for
 *  the places that put it on a `<button>` of their own. */
export const cardPillClassName = cn(
  buttonBase,
  buttonVariants.chip,
  buttonSizes.chip,
  "shrink-0 select-none focus-visible:outline-none disabled:opacity-60",
)

/** The menu rows, one per action. */
export function ConnectMenuContent({ choices, minWidth }: { choices: ConnectChoice[]; minWidth?: number }) {
  return (
    <DropdownMenuContent align="end" sideOffset={4} style={{ minWidth }}>
      {choices.map((choice) => (
        <DropdownMenuItem
          key={choice.id ?? choice.label}
          aria-label={choice.name ?? choice.label}
          onClick={(event) => {
            event.stopPropagation()
            choice.run()
          }}
        >
          {choice.label}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  )
}

interface CardConnectButtonProps {
  label: string
  /** The pill's accessible name, such as "Connect Linear". */
  name?: string
  /** Choices for the menu. With none, the pill runs `onSelect`. */
  choices?: ConnectChoice[]
  onSelect?: () => void
  /** Shows this icon in place of `label`, which becomes the hover hint. */
  icon?: CardActionIcon
  /** Marks a connected app's pill, for styling and tests. */
  state?: "connected" | "disconnected"
  /** Lets a first-run tip point at this pill, and name the app it connects. */
  tourAnchor?: string
  tourLabel?: string
}

// The menu renders in a portal, but React still bubbles its clicks through the
// pill's wrapper, which is where they stop.
const stop = (event: React.SyntheticEvent) => event.stopPropagation()

/**
 * A card's top-right action. With one way to connect it is a plain pill; with
 * more it opens the menu of choices. Clicks never reach the card underneath,
 * so choosing an option does not also open the app.
 */
export function CardConnectButton(props: CardConnectButtonProps) {
  if (props.icon) return <CardIconButton {...props} icon={props.icon} />
  const { label, name, choices, onSelect, state, tourAnchor, tourLabel } = props
  if (!choices || choices.length === 0) {
    return (
      <button type="button" data-slot="app-card-action" data-state={state} data-tour={tourAnchor} data-tour-label={tourLabel} aria-label={name ?? label} className={cardPillClassName}
        onClick={(event) => { event.stopPropagation(); onSelect?.() }}>
        {label}
      </button>
    )
  }
  if (onSelect) {
    return (
      <span className="inline-flex shrink-0 overflow-hidden rounded-[var(--puffle-radius-md)]" onClick={stop} onPointerDown={stop}>
        <button type="button" data-slot="app-card-action" data-state={state} aria-label={name ?? label} className={cn(cardPillClassName, "rounded-r-none border-r-0 pr-1.5")}
          onClick={onSelect}>{label}</button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={`${name ?? label} options`} className={cn(cardPillClassName, "rounded-l-none px-1.5")}>
              <ChevronDownIcon aria-hidden className="size-3.5 text-puffle-muted" />
            </button>
          </DropdownMenuTrigger>
          <ConnectMenuContent choices={choices} />
        </DropdownMenu>
      </span>
    )
  }
  return (
    <span onClick={stop} onPointerDown={stop}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" data-slot="app-card-action" data-state={state} data-tour={tourAnchor} data-tour-label={tourLabel} aria-label={name ?? label} className={cardPillClassName}>
            {label}
            <ChevronDownIcon aria-hidden className={cn("size-3.5 text-puffle-muted")} />
          </button>
        </DropdownMenuTrigger>
        <ConnectMenuContent choices={choices} />
      </DropdownMenu>
    </span>
  )
}

/**
 * The icon form of a card's action, with no chevron. Clicking it runs its one
 * action, or opens every option: its own action first, unless a choice already
 * offers it under the same words.
 */
function CardIconButton({ label, name, choices = [], onSelect, icon, state, tourAnchor, tourLabel }: CardConnectButtonProps & { icon: CardActionIcon }) {
  const look: { Icon: IconComponent; className?: string } = CARD_ACTION_ICONS[icon]
  const menu = onSelect && choices.length > 0 && !choices.some((choice) => choice.label === label)
    ? [{ label, name, run: onSelect }, ...choices]
    : choices
  const pill = (
    <button type="button" data-slot="app-card-action" data-state={state} data-tour={tourAnchor} data-tour-label={tourLabel} aria-label={name ?? label}
      className={cn(cardPillClassName, "size-7 px-0")}
      onClick={menu.length > 0 ? undefined : (event) => { event.stopPropagation(); onSelect?.() }}>
      <look.Icon aria-hidden className={cn("size-4", look.className)} />
    </button>
  )
  // Closing the menu, or a dialog the pill opened, gives the pill the focus
  // back, which must not bring its hint up again.
  if (menu.length === 0) return <Hint label={label} hoverOnly>{pill}</Hint>
  return (
    <span onClick={stop} onPointerDown={stop}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Hint label={label} hoverOnly>{pill}</Hint>
        </DropdownMenuTrigger>
        <ConnectMenuContent choices={menu} />
      </DropdownMenu>
    </span>
  )
}
