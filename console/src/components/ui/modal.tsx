"use client";

import { createContext, useContext, useEffect, useRef, useId, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ChevronDownIcon, XIcon } from "@/components/ui/icons";
import { Notice } from "@/components/ui/notice";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select";
import { SmoothHeight } from "@/components/ui/smooth-height";
import { ActionButton } from "@/components/ui/action-button";
import { AppLogo } from "@/components/ui/app-card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** The one action row every window ends with: a hairline, then its buttons on the right. */
export const modalFooterClassName = "confirm-actions mt-5 shrink-0";

/** Cancel reads in the text colour, not the muted grey of other outline buttons. */
const modalCancelClassName = "text-foreground dark:text-foreground";

/** What Tab can reach inside a window. */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

/** Where a window's own content puts its action row: below the content, outside its eased height. */
const FooterSlot = createContext<HTMLElement | null>(null);

/**
 * A window's action row, written where its content decides it. Inside a Modal
 * it is drawn below the content, so it moves with the window's edge as the
 * content grows or shrinks; anywhere else it stays where it is written.
 */
export function ModalFooter({ children }: { children: ReactNode }) {
  const slot = useContext(FooterSlot);
  const footer = <footer className={modalFooterClassName}>{children}</footer>;
  return slot ? createPortal(footer, slot) : footer;
}

export interface ModalDropdownOption {
  value: string;
  label: string;
}

export interface ModalDropdownProps {
  label: string;
  options: ModalDropdownOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export interface ModalAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
  loadingLabel?: string;
  variant?: "primary" | "destructive" | "danger" | "secondary";
  dropdownOptions?: {
    label: string;
    onClick: () => void;
  }[];
}

export interface ModalSecondaryAction {
  label?: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface ModalProps {
  title: string;
  mark?: ReactNode;
  brand?: boolean;
  badge?: string;
  /** Draws the badge in the danger color, for a state that needs attention. */
  badgeTone?: "danger";
  onClose: () => void;
  error?: string | null;
  onDismissError?: () => void;
  description?: ReactNode;
  dropdown?: ModalDropdownProps;
  children?: ReactNode;
  primaryAction?: ModalAction;
  destructiveAction?: ModalAction;
  secondaryAction?: ModalSecondaryAction;
  leftAction?: ReactNode;
  tertiaryAction?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** Classes for the body, e.g. "!pb-0" when the content ends in its own buttons. */
  bodyClassName?: string;
  maxWidth?: "sm" | "md" | "lg" | "xl" | "2xl" | string;
  role?: "dialog" | "alertdialog";
  autoFocusButton?: "primary" | "destructive" | "secondary" | "panel" | "none";
  dividers?: boolean;
  /** Eases the window's height when its content changes, for windows whose content steps through states. */
  smoothHeight?: boolean;
  /** Whether a click outside or Escape closes it. The close button always does. */
  dismissible?: boolean;
  /** Names the window for tests and styling, as `data-slot`. */
  slot?: string;
  /**
   * "window" puts the title and close button in a header row above a scrolling body.
   * "stack" is the compact dialog card: title, description and children stacked with
   * even gaps, with the page behind it locked; its children carry their own action row.
   */
  layout?: "window" | "stack";
  /** Shows the close button; a stack dialog can hide it while it is busy. */
  closeButton?: boolean;
  /** Where focus goes when it closes, when not the element that opened it. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export function Modal({
  title,
  mark,
  brand: _brand = true,
  badge,
  badgeTone,
  onClose,
  error,
  onDismissError,
  description,
  dropdown,
  children,
  primaryAction,
  destructiveAction,
  secondaryAction,
  leftAction,
  tertiaryAction,
  footer,
  className,
  bodyClassName,
  maxWidth = "lg",
  role,
  autoFocusButton,
  dividers: _dividers = false,
  smoothHeight = false,
  dismissible = true,
  slot,
  layout = "window",
  closeButton = true,
  returnFocusRef
}: ModalProps) {
  const panel = useRef<HTMLDivElement | null>(null);
  const destructiveBtnRef = useRef<HTMLButtonElement | null>(null);
  const primaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const secondaryBtnRef = useRef<HTMLButtonElement | null>(null);
  const close = useRef({ onClose, dismissible });
  const [footerSlot, setFooterSlot] = useState<HTMLDivElement | null>(null);
  const titleId = useId();
  const stack = layout === "stack";

  useEffect(() => {
    close.current = { onClose, dismissible };
  }, [onClose, dismissible]);

  // The stack layout's dialog handles Escape and focus; its focus return is in onCloseAutoFocus.
  useEffect(() => {
    if (stack) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && close.current.dismissible) close.current.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Read during the first render, before an autofocused field inside takes focus.
  const [opener] = useState(() => (typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null));

  // Whatever had focus before the window opened gets it back when it closes.
  useEffect(() => () => {
    if (stack) return;
    const target = returnFocusRef?.current ?? opener;
    if (target?.isConnected) target.focus({ preventScroll: true });
  }, [opener, returnFocusRef, stack]);

  // Focus once, when the modal opens: the action you would press, as ConfirmDialog
  // does, and the card itself only as a fallback. Doing it on every render would
  // pull focus out of any field inside the modal while someone types.
  useEffect(() => {
    if (stack) return;
    const focusTarget = autoFocusButton ?? (destructiveAction ? "destructive" : primaryAction ? "primary" : "panel");
    if (focusTarget === "destructive") {
      destructiveBtnRef.current?.focus();
    } else if (focusTarget === "primary") {
      primaryBtnRef.current?.focus();
    } else if (focusTarget === "secondary") {
      secondaryBtnRef.current?.focus();
    } else if (focusTarget === "panel") {
      panel.current?.focus();
    }
    // Opening only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hasFooter =
    footer !== undefined ||
    primaryAction !== undefined ||
    destructiveAction !== undefined ||
    secondaryAction !== undefined ||
    leftAction !== undefined ||
    tertiaryAction !== undefined;

  const maxWidthClass =
    maxWidth === "sm"
      ? "max-w-[420px]"
      : maxWidth === "md"
        ? "max-w-[460px]"
        : maxWidth === "lg"
          ? "max-w-[560px]"
          : maxWidth === "xl"
            ? "max-w-[640px]"
            : maxWidth === "2xl"
              ? "max-w-[720px]"
              : maxWidth;

  const resolvedRole = role ?? (destructiveAction ? "alertdialog" : "dialog");

  /** Tab and Shift+Tab wrap within the window, so nothing behind it can be reached while it is open. */
  const keepFocusInside = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab" || panel.current === null) return;
    // A window opened inside this one keeps its own focus; this one stays out of it.
    event.stopPropagation();
    const items = Array.from(panel.current.querySelectorAll<HTMLElement>(FOCUSABLE))
      .filter((item) => item.closest("[inert], [hidden]") === null && (item.checkVisibility?.() ?? true));
    if (items.length === 0) {
      event.preventDefault();
      panel.current.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === panel.current || !panel.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !panel.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  if (stack) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent
          // Never scrolls sideways, as in the window layout.
          className={cn("grid-cols-[minmax(0,1fr)] overflow-x-hidden", className)}
          onCloseAutoFocus={(event) => {
            // There is no DialogTrigger to return to, so focus goes back to the opener.
            event.preventDefault();
            const target = returnFocusRef?.current ?? opener;
            if (target?.isConnected) target.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={dismissible ? undefined : (event) => event.preventDefault()}
          onInteractOutside={dismissible ? undefined : (event) => event.preventDefault()}
          showCloseButton={closeButton}
          {...(slot ? { "data-slot": slot } : {})}
        >
          <DialogHeader>
            {mark}
            <DialogTitle>{title}</DialogTitle>
            {description && <DialogDescription>{description}</DialogDescription>}
          </DialogHeader>
          {error && error.trim() !== "" && (
            <Notice onDismiss={onDismissError} title={error} tone="error">{null}</Notice>
          )}
          {children}
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <div
      className="confirm-scrim animate-in fade-in-0 duration-150"
      onClick={() => { if (dismissible) onClose(); }}
      role="presentation"
    >
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        data-slot={slot}
        // The same plain card as ConfirmDialog: no rules between sections, no framed boxes.
        className={`confirm-dialog relative flex max-h-[88vh] flex-col overflow-hidden outline-none ${maxWidthClass} animate-in fade-in-0 zoom-in-95 duration-150 select-none ${className ?? ""}`}
        style={{ width: "100%" }}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={keepFocusInside}
        ref={panel}
        role={resolvedRole}
        tabIndex={-1}
      >
        <header className="confirm-head shrink-0">
          <div className="flex min-w-0 items-center gap-3">
            {/* The logo stands on its own, as on the Plugins page. */}
            {mark && <AppLogo logo={mark} bare />}
            <h2 className="truncate" id={titleId}>{title}</h2>
            {badge && (
              <span className={badgeTone === "danger"
                ? "shrink-0 rounded-[var(--puffle-radius-sm)] bg-[color-mix(in_srgb,var(--danger)_14%,transparent)] px-1.5 text-chip text-[var(--danger)]"
                : "shrink-0 rounded-[var(--puffle-radius-sm)] bg-chip-fill px-1.5 text-chip text-puffle-muted"}>
                {badge}
              </span>
            )}
          </div>
          <button aria-label="Close" className="sheet-close" onClick={onClose} type="button">
            <XIcon aria-hidden="true" className="size-4" />
          </button>
        </header>

        {/* Never scrolls sideways: it spans the card's side padding so edge highlights fit, and its
            one column shrinks so content wraps or truncates. Content that needs more room gets a wider maxWidth. */}
        <div className={`confirm-copy -mx-5 flex min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] flex-col overflow-x-hidden overflow-y-auto !px-5 text-body text-puffle-muted ${hasFooter && footer === undefined ? "!pb-0" : ""} ${bodyClassName ?? ""}`}>
          {error && error.trim() !== "" && (
            <Notice className="mt-1 mb-2 shrink-0" onDismiss={onDismissError} title={error} tone="error">{null}</Notice>
          )}

          {description && (
            <div className="text-body text-puffle-muted">
              {description}
            </div>
          )}

          {dropdown && (
            <label className="field w-full flex flex-col gap-1.5">
              <span className="field-label text-chip text-neutral-800 dark:text-white">
                {dropdown.label}
              </span>
              <Select
                disabled={dropdown.disabled}
                onValueChange={dropdown.onChange}
                value={dropdown.value}
              >
                <SelectTrigger
                  aria-label={dropdown.label}
                  className="w-full h-10 px-3.5 py-2 rounded-lg border border-neutral-200 dark:border-[var(--puffle-border)] bg-card hover:bg-muted/50 hover:border-neutral-300 dark:hover:border-[var(--puffle-border-strong)] focus:border-neutral-400 dark:focus:border-[var(--puffle-border-strong)] focus:outline-none focus-visible:outline-none focus-visible:ring-0 focus:ring-0 text-neutral-900 dark:text-white text-caption transition-colors flex items-center justify-between"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="w-[var(--radix-select-trigger-width)]">
                  {dropdown.options.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={option.value}
                    >
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}

          <FooterSlot.Provider value={footerSlot}>
            {smoothHeight ? <SmoothHeight>{children}</SmoothHeight> : children}
          </FooterSlot.Provider>
        </div>
        <div className="flex shrink-0 flex-col empty:hidden" ref={setFooterSlot} />

        {hasFooter && (
          footer !== undefined ? (
            footer
          ) : (
            <footer className={modalFooterClassName}>
              <div className="flex items-center gap-2">
                {leftAction}
              </div>
              <div className="flex items-center gap-2.5 ml-auto">
                {secondaryAction && (
                  <ActionButton
                    disabled={secondaryAction.disabled}
                    className={modalCancelClassName}
                    onClick={secondaryAction.onClick}
                    ref={secondaryBtnRef}
                  >
                    {secondaryAction.label ?? "Cancel"}
                  </ActionButton>
                )}
                {tertiaryAction}
                {destructiveAction && (
                  <ActionButton
                    disabled={destructiveAction.disabled || destructiveAction.loading}
                    onClick={destructiveAction.onClick}
                    ref={destructiveBtnRef}
                    variant="destructive"
                  >
                    {destructiveAction.loading
                      ? (destructiveAction.loadingLabel ?? `${destructiveAction.label}...`)
                      : destructiveAction.label}
                  </ActionButton>
                )}
                {primaryAction && (
                  primaryAction.dropdownOptions && primaryAction.dropdownOptions.length > 0 ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          className={`group/connect-btn button ${primaryAction.variant === "destructive" || primaryAction.variant === "danger" ? "danger" : "primary"} flex items-center justify-between !pl-3.5 !pr-2 gap-1.5 cursor-pointer select-none transition-colors text-action`}
                          disabled={primaryAction.disabled || primaryAction.loading}
                          type="button"
                        >
                          <span
                            className="flex-1 text-center"
                            onClick={(e) => {
                              e.stopPropagation();
                              primaryAction.onClick();
                            }}
                          >
                            {primaryAction.loading
                              ? (primaryAction.loadingLabel ?? `${primaryAction.label}...`)
                              : primaryAction.label}
                          </span>
                          <span className="opacity-0 group-hover/connect-btn:opacity-100 transition-opacity flex items-center justify-center p-0.5 text-white hover:text-white/80 dark:text-neutral-950 dark:hover:text-black cursor-pointer select-none rounded shrink-0">
                            <ChevronDownIcon className="size-4" />
                          </span>
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" sideOffset={6}>
                        {primaryAction.dropdownOptions.map((opt, idx) => (
                          <DropdownMenuItem
                            key={idx}
                            onClick={opt.onClick}
                          >
                            {opt.label}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <ActionButton
                      disabled={primaryAction.disabled || primaryAction.loading}
                      onClick={primaryAction.onClick}
                      ref={primaryBtnRef}
                      variant={primaryAction.variant === "destructive" || primaryAction.variant === "danger" ? "destructive" : "primary"}
                    >
                      {primaryAction.loading
                        ? (primaryAction.loadingLabel ?? `${primaryAction.label}...`)
                        : primaryAction.label}
                    </ActionButton>
                  )
                )}
              </div>
            </footer>
          )
        )}
      </div>
    </div>
  );
}
