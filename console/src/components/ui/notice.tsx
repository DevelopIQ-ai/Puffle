"use client";

import { XIcon } from "@/components/ui/icons";
import type { ReactNode } from "react";
import { ActionButton } from "@/components/ui/action-button";
import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";

export type NoticeTone = "error" | "warning" | "info" | "success";

export interface NoticeAction {
  label: string;
  /** The accessible name, when the label alone would be unclear. */
  name?: string;
  onClick: () => void;
  disabled?: boolean;
}

/** A filled mark per tone. */
const ICONS: Record<NoticeTone, ReactNode> = {
  error: <svg viewBox="0 0 24 24">
    <path className="notice-icon-shape" d="M10.27 3.6a2 2 0 0 1 3.46 0l8.14 14.1a2 2 0 0 1-1.73 3H3.86a2 2 0 0 1-1.73-3z" />
    <path className="notice-icon-glyph" d="M12 9.2v4.3M12 16.9v.01" />
  </svg>,
  warning: <svg viewBox="0 0 24 24">
    <path className="notice-icon-shape" d="M10.59 2.59a2 2 0 0 1 2.82 0l8 8a2 2 0 0 1 0 2.82l-8 8a2 2 0 0 1-2.82 0l-8-8a2 2 0 0 1 0-2.82z" />
    <path className="notice-icon-glyph" d="M12 7.8v4.6M12 15.9v.01" />
  </svg>,
  info: <svg viewBox="0 0 24 24">
    <circle className="notice-icon-shape" cx="12" cy="12" r="10" />
    <path className="notice-icon-glyph" d="M12 11.2v4.8M12 8v.01" />
  </svg>,
  success: <svg viewBox="0 0 24 24">
    <path className="notice-icon-shape" d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76z" />
    <path className="notice-icon-glyph" d="m8.8 12.2 2.2 2.2 4.2-4.4" />
  </svg>
};

/** Without a title, the first sentence is the heading and the rest the detail. */
function headingAndDetail(title: ReactNode, children: ReactNode): { heading: ReactNode; detail: ReactNode } {
  if (title) return { heading: title, detail: children };
  if (typeof children !== "string") return { heading: children, detail: null };
  const split = /^([\s\S]{12,160}?[.!?])\s+(?=[A-Z"'])([\s\S]+)$/u.exec(children.trim());
  return split ? { heading: split[1], detail: split[2] } : { heading: children, detail: null };
}

/** A closing "Please try again." only repeats a Try again button. */
const RETRY_ONLY = /^(?:please\s+)?try again(?:\s+(?:in a moment|later|shortly))?[.!]?$/iu;

/** One message for the member, used by the composer, chat cards and pages alike. */
export function Notice({
  actions = [],
  children,
  className,
  dismissLabel,
  onDismiss,
  singleLine = false,
  title,
  tone = "error"
}: {
  actions?: readonly NoticeAction[];
  children: ReactNode;
  className?: string;
  /** The close button's name, when the default does not fit. */
  dismissLabel?: string;
  /** Adds a close button. */
  onDismiss?: () => void;
  /** Keeps the message to one line; the full text shows on hover. */
  singleLine?: boolean;
  title?: ReactNode;
  tone?: NoticeTone;
}) {
  const { heading, detail } = headingAndDetail(title, children);
  // Next to a retry button the closing "Try again." is left to screen readers.
  const redundant = typeof detail === "string" && actions.length > 0 && RETRY_ONLY.test(detail.trim());
  // An error or a warning asks for its last action with a solid button; other notices keep every button quiet.
  const primaryIndex = tone === "error" || tone === "warning" ? actions.length - 1 : -1;
  return (
    <div
      className={cn("notice", `notice-${tone}`, singleLine && "notice-single", className)}
      data-tone={tone}
      role={tone === "error" || tone === "warning" ? "alert" : "status"}
      title={singleLine && typeof children === "string" ? children : undefined}
    >
      <span aria-hidden="true" className="notice-icon">{ICONS[tone]}</span>
      <div className="notice-text">
        <p className="notice-title">{heading}</p>
        {/* A space keeps the lines apart when read as one sentence. */}
        {detail ? <>{" "}<p className={cn("notice-message", redundant && "sr-only")}>{detail}</p></> : null}
      </div>
      {actions.length > 0 || onDismiss ? <div className="notice-actions">
        {actions.map((action, index) => (
          <ActionButton
            aria-label={action.name}
            disabled={action.disabled}
            key={action.label}
            onClick={action.onClick}
            size="sm"
            variant={index === primaryIndex ? "primary" : "outline"}
          >
            {action.label}
          </ActionButton>
        ))}
        {onDismiss ? (
          <Hint label="Dismiss">
            <button
              aria-label={dismissLabel ?? (tone === "error" ? "Dismiss error" : "Dismiss notice")}
              className="notice-dismiss"
              onClick={onDismiss}
              type="button"
            >
              <XIcon />
            </button>
          </Hint>
        ) : null}
      </div> : null}
    </div>
  );
}
