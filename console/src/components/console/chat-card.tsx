"use client";

import { useId, useState, type ComponentProps, type ReactNode } from "react";
import { ChevronRightIcon } from "@/components/ui/icons";
import { Notice, type NoticeAction } from "@/components/ui/notice";
import { cn } from "@/lib/utils";

/** The surface every card in the chat wears, shared with the notices (`.chat-card` in console.css). */
export const CHAT_CARD_SURFACE = "chat-card text-puffle";
/** A card that is one line: as tall as a header with a button. */
export const CHAT_CARD_ROW = "flex min-h-13 items-center gap-3 px-4 py-2.5";
export const CHAT_CARD_FIELD_LABEL = "grid gap-1.5 text-caption text-puffle-muted";
export const CHAT_CARD_FIELD_INPUT = "h-9 rounded-[8px] px-3 text-puffle";
/** A field in a dialog opened from a chat card, over `formControlClass`. */
export const CHAT_DIALOG_FIELD_LABEL = "grid gap-1.5 text-item-title text-puffle";
export const CHAT_CARD_CHECKBOX = "size-3.5 shrink-0 cursor-pointer accent-puffle-fill";
/** A bordered box inside a card, such as a change under review. */
export const CHAT_CARD_INSET = "rounded-[8px] border border-border p-3";

/** Icon, title, what to do under it, and actions on the right that wrap under the text when narrow. */
export function ChatCardHeader({ icon, eyebrow, title, action, children }: {
  icon?: ReactNode;
  /** A quiet line above the title, such as the service and account an action runs in. */
  eyebrow?: ReactNode;
  title: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-4">
    <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
      {icon != null && <span aria-hidden="true" className="flex h-5 shrink-0 items-center text-puffle-muted [&_svg]:size-4">{icon}</span>}
      <div className="grid min-w-0 gap-0.5">
        {eyebrow != null && <div className="break-words text-caption text-puffle-muted">{eyebrow}</div>}
        <h3 className="break-words text-item-title text-puffle">{title}</h3>
        {children}
      </div>
    </div>
    {/* Centre on the title line, and grow when actions wrap in a narrow card. */}
    {action && <div className="ml-6 flex min-h-5 min-w-0 flex-wrap items-center gap-2 whitespace-nowrap">{action}</div>}
  </div>;
}

export function ChatCardDescription({ className, children, ...props }: ComponentProps<"p">) {
  return <p className={cn("break-words text-body text-puffle-muted", className)} {...props}>{children}</p>;
}

/** A quiet note or control on the left, the actions on the right. */
export function ChatCardFooter({ note, start, children, className }: { note?: ReactNode; start?: ReactNode; children?: ReactNode; className?: string }) {
  return <div className={cn("flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-1", className)}>
    {note && <p className="min-w-0 flex-1 basis-64 break-words text-caption text-puffle-muted">{note}</p>}
    {start}
    {children && <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{children}</div>}
  </div>;
}

/** Detail kept folded behind a quiet label with a chevron. */
export function ChatCardDetails({ label = "Details", children }: { label?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="grid gap-1">
    <button aria-controls={id} aria-expanded={open} className="inline-flex w-fit cursor-pointer items-center gap-0.5 text-caption text-puffle-muted transition-colors hover:text-puffle" onClick={() => setOpen(value => !value)} type="button">
      {label}
      <ChevronRightIcon aria-hidden="true" className={cn("size-3.5 transition-transform duration-150", open && "rotate-90")} />
    </button>
    {open && <div className="grid gap-0.5 text-caption text-puffle-muted" id={id}>{children}</div>}
  </div>;
}

/** A quiet note at the bottom of a card, such as when it expires. */
export function ChatCardMeta({ children }: { children: ReactNode }) {
  return <p className="break-words text-caption text-puffle-muted">{children}</p>;
}

/** An error inside a card, drawn as an error notice with the message kept whole. */
export function ChatCardAlert({ actions, className, onDismiss, children }: { actions?: readonly NoticeAction[]; className?: string; onDismiss?: () => void; children: ReactNode }) {
  return <Notice actions={actions} className={className} dismissLabel="Dismiss" onDismiss={onDismiss} title={children} tone="error">{null}</Notice>;
}

export function ChatCardError({ message, disabled = false, onRetry, onDismiss }: {
  message: ReactNode;
  disabled?: boolean;
  onRetry?: () => void;
  onDismiss?: () => void;
}) {
  return <ChatCardAlert actions={onRetry ? [{ label: "Try again", onClick: onRetry, disabled }] : undefined} onDismiss={onDismiss}>{message}</ChatCardAlert>;
}
