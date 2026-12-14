"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ProductTourAnimation } from "@/lib/product-tour";
import { cn } from "@/lib/utils";
import { triggerConfettiBurst, triggerCornerConfetti } from "../setup-pane";
import { useCornerCardLayout, useSeenOnLeave, useSomethingElseOpen } from "./hooks";
import { TipMotion } from "./motion";
import { TipBody, TipCornerClose, tipSurface } from "./tip-body";
import { hasButtons, type TipButtons } from "./tip-buttons";

/**
 * A card in the corner, for a step with nothing on the page to point at: the
 * welcome, a win, the end of the journey, or the way to a settings page.
 */
export function TipCard({ id, title, body, buttons, animation, celebrate, done = false, once = false, onClose }: {
  /** Marks the card on the page, as `data-product-tour`. */
  id: string;
  title: string;
  body: string;
  buttons: TipButtons;
  animation?: ProductTourAnimation;
  /** Confetti as the card lands: a burst from the card for a win, or from every corner of the screen for the finale. */
  celebrate?: "burst" | "corners";
  /** A win: a tick after the title. */
  done?: boolean;
  /** Shown once: leaving it up counts as read, even with buttons. */
  once?: boolean;
  onClose: () => void;
}) {
  const titleId = useId();
  const [card, setCard] = useState<HTMLElement | null>(null);
  const celebratedId = useRef<string | null>(null);
  const [mounted, setMounted] = useState(false);
  const blocked = useSomethingElseOpen();
  const { bottom, fits } = useCornerCardLayout(card);
  useEffect(() => setMounted(true), []);
  useSeenOnLeave((once || !hasButtons(buttons)) && mounted && fits, onClose);

  useEffect(() => {
    if (!fits || blocked || celebrate === undefined || card === null || celebratedId.current === id) return;
    celebratedId.current = id;
    if (celebrate === "corners") {
      triggerCornerConfetti();
      return;
    }
    const box = card.getBoundingClientRect();
    triggerConfettiBurst(box.left + box.width / 2, box.top + 24);
  }, [blocked, card, celebrate, fits, id]);

  // A card waits while a dialog or sheet is open, like connecting a model
  // account, rather than landing on top of it.
  if (!mounted || blocked) return null;

  return createPortal(
    <section
      aria-hidden={!fits}
      aria-labelledby={titleId}
      className={cn(
        tipSurface,
        "fixed left-4 right-4 z-40 transition-none duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] animate-in fade-in-0 slide-in-from-bottom-3 motion-reduce:animate-none sm:left-auto sm:w-[272px]"
      )}
      data-product-tour={id}
      ref={setCard}
      style={{ bottom, visibility: fits ? "visible" : "hidden" }}
    >
      {/* A phone keeps the card short, so it does not cover the new chat's composer. */}
      <TipMotion animation={animation} className="hidden h-[136px] sm:block" />
      {animation !== undefined && <TipCornerClose buttons={buttons} className="hidden sm:inline-flex" />}
      <TipBody body={body} buttons={buttons} closeInCorner={animation !== undefined && "sm"} done={done} title={title} titleId={titleId} />
    </section>,
    document.body
  );
}
