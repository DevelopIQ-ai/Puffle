import type { ProductTourTarget } from "@/lib/product-tour";

/**
 * Reading the page the tips sit on: finding what a tip points at, whether
 * something else is open over it, and pressing it for the person. Plain
 * functions with no React, so the hooks and parts can share them.
 */

/** Anything with a box on screen, which a callout can be anchored to. */
export interface Measurable {
  getBoundingClientRect(): DOMRect;
}

/** A target found on the page, and the element that carries its `data-tour`. */
export interface FoundTarget {
  element: HTMLElement;
  target: ProductTourTarget;
}

/** A modal or another popover on screen: a tip waits rather than sit over it. */
export function somethingElseIsOpen(): boolean {
  return document.querySelector(
    '[role="dialog"][data-state="open"]:not([data-product-tour]), [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]'
  ) !== null;
}

/** On screen, and part of the real page rather than its loading drawing. */
export function visible(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  if (element.closest("[hidden], [inert], [aria-hidden='true'], [aria-busy='true'], [data-slot='page-skeleton']") !== null) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/** The first target on screen, in the order the tip prefers them. */
export function findTarget(targets: readonly ProductTourTarget[]): FoundTarget | null {
  for (const target of targets) {
    if (target.anchor === null) continue;
    for (const element of document.querySelectorAll<HTMLElement>(`[data-tour="${target.anchor}"]`)) {
      if (visible(element)) return { element, target };
    }
  }
  return null;
}

function isTextField(node: Element): node is HTMLInputElement | HTMLTextAreaElement {
  return node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement;
}

/**
 * Does what a tip points at: puts the cursor in a text box, or presses a
 * button. A button that waits for something typed first, like Invite before an
 * address, puts the cursor in the text box beside it instead.
 */
export function pressTarget(targets: readonly ProductTourTarget[]) {
  const element = findTarget(targets)?.element;
  if (element === undefined) return;
  if (isTextField(element)) {
    element.focus();
    return;
  }
  if (element instanceof HTMLButtonElement && element.disabled) {
    let around: HTMLElement | null = element.parentElement;
    for (let level = 0; around !== null && level < 3; level += 1, around = around.parentElement) {
      const field = around.querySelector("input:not([type='hidden']):not([disabled]), textarea:not([disabled])");
      if (field !== null && isTextField(field)) {
        field.focus();
        return;
      }
    }
    return;
  }
  // A menu, like Skills' Add or a plugin's Connect, opens on pointer down rather than on a click.
  if (element.getAttribute("aria-haspopup") === "menu") {
    element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, isPrimary: true, pointerType: "mouse" }));
    return;
  }
  element.click();
}

/**
 * Where a text box is typed in: its placeholder's lines, so a tip sits just
 * under them and points at the place to type rather than covering them or
 * aiming at the middle of the box. It keeps the element as its context, so the
 * tip still follows it when the page scrolls.
 */
export function firstLineOf(element: HTMLElement): Measurable & { contextElement: HTMLElement } {
  return {
    contextElement: element,
    getBoundingClientRect() {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const lineHeight = Number.parseFloat(style.lineHeight) || 20;
      const placeholder = isTextField(element) ? element.placeholder : "";
      const lines = Math.max(1, placeholder.split("\n").length);
      const left = box.left + (Number.parseFloat(style.paddingLeft) || 0);
      const top = box.top + (Number.parseFloat(style.paddingTop) || 0);
      return new DOMRect(left, top, Math.min(160, box.width), lineHeight * lines);
    }
  };
}
