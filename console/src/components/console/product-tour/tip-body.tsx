"use client";

import { ArrowRightIcon, CheckIcon, XIcon } from "@/components/ui/icons";

import { ActionButton } from "@/components/ui/action-button";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";
import { hasButtons, type TipButtons } from "./tip-buttons";

/** The dark surface every tip sits on, a card or a callout alike. */
export const tipSurface =
  "rounded-[var(--puffle-radius-lg)] border border-tip-border bg-tip p-[5px] text-tip-text shadow-[0_12px_32px_-12px_rgba(0,0,0,0.45)]";

/** Whether a tip gets an X: only one with a button to press; one that is just a line closes itself once read. */
function closes(buttons: TipButtons): boolean {
  return buttons.dismiss !== undefined && hasButtons(buttons);
}

/**
 * The X in the top-right corner of a tip's motion graphic: just the icon, in
 * a mid gray that shows on the graphic's light frames and its dark ones. Its
 * tip is positioned, so it sits there.
 */
export function TipCornerClose({ buttons, className }: { buttons: TipButtons; className?: string }) {
  if (!closes(buttons)) return null;
  return (
    <IconButton
      aria-label="Close tip"
      className={cn(
        "absolute right-2.5 top-2.5 z-10 text-neutral-500 hover:bg-transparent hover:text-neutral-700 focus-visible:ring-neutral-500/40 dark:text-neutral-500 dark:hover:text-neutral-700",
        className
      )}
      onClick={buttons.dismiss}
      size="sm"
    >
      <XIcon aria-hidden />
    </IconButton>
  );
}

/**
 * What every tip says, on a card or a callout: a title, a line and its
 * buttons. A tip with a button to press also has an X that closes it for
 * good, at the end of the title, which is the top of a tip with no motion
 * graphic. Above a graphic, `TipCornerClose` puts it in the graphic's corner.
 */
export function TipBody({ title, titleId, body, bodyId, buttons, done = false, closeInCorner = false }: {
  title: string;
  titleId: string;
  body: string;
  bodyId?: string;
  buttons: TipButtons;
  /** Something just completed: a tick after the title. */
  done?: boolean;
  /** The X is in the motion graphic's corner instead: always, or from the width the graphic shows at. */
  closeInCorner?: boolean | "sm";
}) {
  const { primary, secondary, dismiss } = buttons;
  return (
    <div className="px-2.5 pb-2 pt-2">
      <div className="flex items-start gap-2">
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-item-title" id={titleId}>
          {title}
          {done && <CheckIcon aria-label="Completed" className="size-3.5 shrink-0" role="img" />}
        </h2>
        {closes(buttons) && closeInCorner !== true && (
          <IconButton
            aria-label="Close tip"
            className={cn(
              "-mr-1 -mt-0.5 text-tip-text/85 hover:bg-tip-text/15 hover:text-tip-text focus-visible:ring-tip-text/40 dark:text-tip-text/85 dark:hover:text-tip-text",
              closeInCorner === "sm" && "sm:hidden"
            )}
            onClick={dismiss}
            size="sm"
          >
            <XIcon aria-hidden />
          </IconButton>
        )}
      </div>
      <p className="mt-0.5 text-body text-tip-text/75" id={bodyId}>{body}</p>
      {hasButtons(buttons) && (
        <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
          {secondary !== undefined && (
            <ActionButton
              className="text-tip-text/85 hover:bg-tip-text/15 hover:text-tip-text dark:text-tip-text/85 dark:hover:text-tip-text"
              onClick={secondary.run}
              size="sm"
              variant="text"
            >
              {secondary.label}
            </ActionButton>
          )}
          {primary !== undefined && (
            <ActionButton onClick={primary.run} size="sm" variant="inverse">
              {primary.label}
              {primary.opensPage && <ArrowRightIcon aria-hidden />}
            </ActionButton>
          )}
        </div>
      )}
    </div>
  );
}
