"use client"

import * as React from "react"
import { Tooltip as TooltipPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

// Open delay for tooltips below the nearest provider; null outside any provider.
const TooltipDelayContext = React.createContext<number | null>(null)

// Once a tooltip has been seen, the next opens after this short rest instead of the full delay.
const WARM_REST_MS = 60
// How long that shortcut lasts after the last tooltip closes.
const COOL_DOWN_MS = 800

// Shared by every tooltip: how many are open, and when the last one closed.
const warmth = { open: 0, lastClosedAt: Number.NEGATIVE_INFINITY }
const isWarm = () => warmth.open > 0 || performance.now() - warmth.lastClosedAt < COOL_DOWN_MS

interface TooltipTiming {
  warm: boolean
  onPointerMove: (event: React.PointerEvent<HTMLElement>) => void
  cancel: () => void
  onFocus: (event: React.FocusEvent<HTMLElement>) => void
}

const TooltipTimingContext = React.createContext<TooltipTiming | null>(null)

// The outermost provider is the app's; nested ones only set their tooltips' delay.
function TooltipProvider({
  delayDuration,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  const inheritedDelay = React.useContext(TooltipDelayContext)
  if (inheritedDelay !== null) {
    return (
      <TooltipDelayContext.Provider value={delayDuration ?? inheritedDelay}>
        {children}
      </TooltipDelayContext.Provider>
    )
  }
  const delay = delayDuration ?? 500
  return (
    <TooltipPrimitive.Provider data-slot="tooltip-provider" delayDuration={delay} {...props}>
      <TooltipDelayContext.Provider value={delay}>{children}</TooltipDelayContext.Provider>
    </TooltipPrimitive.Provider>
  )
}

function focusVisible(element: HTMLElement): boolean {
  try {
    return element.matches(":focus-visible")
  } catch {
    return true
  }
}

/**
 * Opens once the pointer rests on the trigger: the provider's delay when cold,
 * WARM_REST_MS while warm. Radix still decides every close.
 */
function Tooltip({
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  delayDuration,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const providerDelay = React.useContext(TooltipDelayContext);
  const restDelay = delayDuration ?? providerDelay ?? 500;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const [warm, setWarm] = React.useState(false);
  const isControlled = controlledOpen !== undefined;
  const open = isControlled ? controlledOpen : uncontrolledOpen;
  const onOpenChange = isControlled ? controlledOnOpenChange : setUncontrolledOpen;
  const restTimer = React.useRef<number | undefined>(undefined);
  const cancel = React.useCallback(() => window.clearTimeout(restTimer.current), []);

  React.useEffect(() => cancel, [cancel]);

  // A rest that was cut short by leaving the window never opens later in the background.
  React.useEffect(() => {
    window.addEventListener("blur", cancel);
    document.addEventListener("visibilitychange", cancel);
    return () => {
      window.removeEventListener("blur", cancel);
      document.removeEventListener("visibilitychange", cancel);
    };
  }, [cancel]);

  React.useEffect(() => {
    if (!open) return;
    warmth.open += 1;
    return () => {
      warmth.open -= 1;
      warmth.lastClosedAt = performance.now();
    };
  }, [open]);

  React.useEffect(() => {
    if (!open) return;

    const handleDismiss = () => {
      onOpenChange?.(false);
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    };

    window.addEventListener("blur", handleDismiss);
    document.addEventListener("visibilitychange", handleDismiss);
    return () => {
      window.removeEventListener("blur", handleDismiss);
      document.removeEventListener("visibilitychange", handleDismiss);
    };
  }, [open, onOpenChange]);

  const timing = React.useMemo<TooltipTiming>(() => {
    const show = () => {
      if (document.visibilityState === "hidden") return;
      setWarm(isWarm());
      // Radix's own signal for "a tooltip opened": any other open tooltip closes.
      document.dispatchEvent(new CustomEvent("tooltip.open"));
      onOpenChange?.(true);
    };
    return {
      warm,
      onPointerMove(event) {
        if (event.pointerType === "touch" || open) return;
        cancel();
        restTimer.current = window.setTimeout(show, isWarm() ? WARM_REST_MS : restDelay);
      },
      cancel,
      onFocus(event) {
        if (open || !focusVisible(event.currentTarget)) return;
        show();
      }
    };
  }, [warm, open, cancel, onOpenChange, restDelay]);

  return (
    <TooltipTimingContext.Provider value={timing}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={open}
        onOpenChange={(next) => {
          if (next) return;
          cancel();
          onOpenChange?.(false);
        }}
        delayDuration={restDelay}
        {...props}
      />
    </TooltipTimingContext.Provider>
  );
}

function TooltipTrigger({
  onPointerMove,
  onPointerLeave,
  onPointerDown,
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  const timing = React.useContext(TooltipTimingContext)
  return (
    <TooltipPrimitive.Trigger
      data-slot="tooltip-trigger"
      onPointerMove={(event) => {
        onPointerMove?.(event)
        timing?.onPointerMove(event)
        // The rest timer is the only hover opener. Radix's own delayed open
        // fires from a stale closure, and its "tooltip.open" event then closes
        // the tooltip the rest timer just opened.
        if (timing && event.pointerType !== "touch") event.preventDefault()
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        timing?.cancel()
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        timing?.cancel()
      }}
      onFocus={(event) => {
        onFocus?.(event)
        timing?.onFocus(event)
      }}
      {...props}
    />
  )
}

function TooltipContent({
  className,
  sideOffset = 4,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  // A cold open fades in; a warm one swaps in at once.
  const warm = React.useContext(TooltipTimingContext)?.warm === true
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-motion={warm ? undefined : "fade"}
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-[70] inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-foreground px-2.5 py-1 text-chip text-background shadow-[var(--puffle-shadow)] border border-neutral-800 dark:border-neutral-700/60 has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[motion=fade]:data-[state=instant-open]:animate-in data-[motion=fade]:data-[state=instant-open]:fade-in-0 data-[motion=fade]:data-[state=instant-open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 select-none pointer-events-none",
          className
        )}
        {...props}
      >
        {children}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
