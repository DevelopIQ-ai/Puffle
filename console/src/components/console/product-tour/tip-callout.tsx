"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover as PopoverPrimitive } from "radix-ui";

import { productTourCopy, type ProductTourTarget } from "@/lib/product-tour";
import { cn } from "@/lib/utils";
import { useSeenOnLeave, useTourAnchor, useTypedPlaceholder, useTypingIn } from "./hooks";
import { TipMotion } from "./motion";
import { firstLineOf, type Measurable } from "./page";
import { TipBody, TipCornerClose, tipSurface } from "./tip-body";
import { hasButtons, type TipButtons } from "./tip-buttons";

export interface TipCalloutProps {
  /** Marks the callout on the page, as `data-product-tour`. */
  id: string;
  /** Where it points: the first of these on screen. */
  targets: readonly ProductTourTarget[];
  /** Examples the text box it points at types out in its placeholder. */
  placeholders?: readonly string[];
  canManage: boolean;
  buttons: TipButtons;
  /**
   * A step that waits to be done: its tip stays put rather than counting as
   * read on leaving the page.
   */
  stays: boolean;
  /** Shown once: leaving it up counts as read, even with buttons. */
  once?: boolean;
  onClose: () => void;
}

/**
 * A callout pointing at the control a step is about, with an outline around
 * that control.
 *
 * A tip closes only when the person deals with it: one of its buttons, or the
 * control it points at. A click elsewhere or Escape leaves it up. A hint, with
 * nothing to press, also counts as read once it has been up a moment and the
 * person leaves the page.
 */
export function TipCallout({ id, targets, placeholders, canManage, buttons, stays, once = false, onClose }: TipCalloutProps) {
  const titleId = useId();
  const bodyId = useId();
  const found = useTourAnchor(targets);
  const anchor = found?.element ?? null;
  const firstLine = found?.target.firstLine === true;
  // One object per element: Radix keeps the anchor in state, so a new one each
  // render would never let it settle.
  const measured = useMemo(() => anchor === null ? null : firstLine ? firstLineOf(anchor) : anchor, [anchor, firstLine]);
  const anchorRef = useRef<Measurable | null>(measured);
  anchorRef.current = measured;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useSeenOnLeave((once || !hasButtons(buttons)) && !stays && anchor !== null, onClose);
  useTypedPlaceholder(anchor, placeholders);
  // A tip under a text box's first line would cover what is typed, so it
  // steps aside while something is being typed there, and comes back if the
  // box is left unfinished.
  const typing = useTypingIn(firstLine ? anchor : null);

  // Clicking what a tip points at is the surest sign it was read, so the tip
  // gets out of the way; not a stand-in, like the chat box for the model tip.
  const standIn = found?.target.standIn === true;
  useEffect(() => {
    if (anchor === null || standIn) return;
    const closeWhenUsed = () => closeRef.current();
    anchor.addEventListener("click", closeWhenUsed);
    return () => anchor.removeEventListener("click", closeWhenUsed);
  }, [anchor, standIn]);

  if (found === null || typing) return null;
  const { element, target } = found;
  const label = element.dataset.tourLabel;
  // The button can name what the tip points at, like "Connect Linear".
  const named: TipButtons = buttons.primary === undefined
    ? buttons
    : { ...buttons, primary: { ...buttons.primary, label: productTourCopy(buttons.primary.label, canManage, label) } };

  return (
    <>
      {target.outline !== false && <TargetOutline element={element} />}
      <PopoverPrimitive.Root modal={false} open>
        <PopoverPrimitive.Anchor virtualRef={anchorRef} />
        <PopoverPrimitive.Portal>
          <PopoverPrimitive.Content
            align={target.align ?? "start"}
            // Clear of the rounded corners, where the arrow would not meet a straight edge.
            arrowPadding={14}
            aria-describedby={bodyId}
            aria-labelledby={titleId}
            className={cn(
              tipSurface,
              "relative z-40 w-[272px] max-w-[calc(100vw-32px)] origin-(--radix-popover-content-transform-origin) outline-hidden duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] data-open:animate-in data-open:fade-in-0 data-open:zoom-in-[0.97] data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none"
            )}
            collisionPadding={16}
            data-product-tour={id}
            hideWhenDetached
            onCloseAutoFocus={(event) => event.preventDefault()}
            // Neither Escape, a click elsewhere nor focus moving away closes a
            // tip. It never takes focus, so the page keeps it throughout.
            onEscapeKeyDown={(event) => event.preventDefault()}
            onFocusOutside={(event) => event.preventDefault()}
            onOpenAutoFocus={(event) => event.preventDefault()}
            onPointerDownOutside={(event) => event.preventDefault()}
            side={target.side ?? "bottom"}
            sideOffset={8}
          >
            <TipMotion animation={target.animation} className="h-[136px]" />
            {target.animation !== undefined && <TipCornerClose buttons={named} />}
            <TipBody
              body={productTourCopy(target.body, canManage, label)}
              bodyId={bodyId}
              buttons={named}
              closeInCorner={target.animation !== undefined}
              title={productTourCopy(target.title, canManage, label)}
              titleId={titleId}
            />
            <TipArrow />
          </PopoverPrimitive.Content>
        </PopoverPrimitive.Portal>
      </PopoverPrimitive.Root>
    </>
  );
}

/**
 * The arrow carries the tip's border on its two sides and tucks into the box
 * by the border's width, so its fill covers the border along its base and the
 * two read as one shape.
 */
function TipArrow() {
  return (
    <PopoverPrimitive.Arrow asChild height={7} width={14}>
      <svg aria-hidden="true" className="-translate-y-px overflow-visible" viewBox="0 0 14 7">
        <path className="fill-tip stroke-tip-border" d="M0 0 L7 7 L14 0" strokeLinejoin="round" strokeWidth={1} />
      </svg>
    </PopoverPrimitive.Arrow>
  );
}

/**
 * The gap between a control and the outline drawn around it. A control with
 * text right under it sets `data-tour-outline-gap` so the outline clears that
 * text instead of crossing it.
 */
const OUTLINE_GAP = 4;

function outlineGap(element: HTMLElement): number {
  const gap = Number.parseFloat(element.dataset.tourOutlineGap ?? "");
  return Number.isFinite(gap) ? gap : OUTLINE_GAP;
}

/**
 * An outline around what a tip points at, so it is plain which control the
 * tip is about, whatever the page behind it looks like. It follows the element
 * frame by frame as the page scrolls or moves, and never catches a click.
 */
function TargetOutline({ element }: { element: HTMLElement }) {
  const [box, setBox] = useState<{ left: number; top: number; width: number; height: number; radius: number } | null>(null);
  const gap = outlineGap(element);

  useEffect(() => {
    let frame = 0;
    const follow = () => {
      const rect = element.getBoundingClientRect();
      const radius = (Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 4) + gap;
      setBox((current) =>
        current !== null
        && current.left === rect.left && current.top === rect.top
        && current.width === rect.width && current.height === rect.height
          ? current
          : { left: rect.left, top: rect.top, width: rect.width, height: rect.height, radius }
      );
      frame = window.requestAnimationFrame(follow);
    };
    follow();
    return () => window.cancelAnimationFrame(frame);
  }, [element, gap]);

  if (box === null || box.width === 0) return null;
  return createPortal(
    <div
      aria-hidden="true"
      className="pointer-events-none fixed z-[39] ring-2 ring-[color-mix(in_srgb,var(--accent)_70%,transparent)] animate-in fade-in-0 duration-500 motion-reduce:animate-none"
      style={{
        left: box.left - gap,
        top: box.top - gap,
        width: box.width + gap * 2,
        height: box.height + gap * 2,
        borderRadius: box.radius
      }}
    />,
    document.body
  );
}
