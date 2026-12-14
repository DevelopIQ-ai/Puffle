"use client";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { workedLabel } from "@/lib/activity";
import { ChevronDownIcon } from "@/components/ui/icons";
import type { ReactNode } from "react";

export interface WorkedProps {
  /** How long the turn took, when its boundary events say. */
  seconds: number | undefined;
  /** The activity lines of the calls behind the answer. */
  children: ReactNode;
}

/**
 * What a settled turn says about the work behind its answer: one row with how
 * long it took, closed, with the activity lines underneath it. The answer is
 * what the turn is for, so the steps stop competing with it once it arrives,
 * but a chat that erases them cannot be checked, and the row is where you go
 * to see what it actually did.
 */
export function Worked({ seconds, children }: WorkedProps) {
  return (
    <Collapsible className="not-prose">
      {/* The row is a way back to the work, not part of the answer, so it sits
          a shade lighter than the muted text around it, and comes up to full
          contrast under the pointer or under a keyboard focus, which is the
          only way a keyboard user has of pointing at it.
          The colour goes on the label and the chevron rather than on the
          trigger, because console.css resets `button { color: inherit }`
          outside any layer, and an unlayered declaration beats every layered
          utility however specific: a text colour on a button is dropped. */}
      <CollapsibleTrigger className="worked-toggle group flex items-center gap-1.5 text-caption">
        <span className="text-muted-foreground/60 transition-colors group-hover:text-foreground group-focus-visible:text-foreground">
          {workedLabel(seconds)}
        </span>
        <ChevronDownIcon className="size-3.5 text-muted-foreground/60 transition group-hover:text-foreground group-focus-visible:text-foreground group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
        <div
          aria-label="Agent work"
          className="mt-2 flex max-h-64 flex-col gap-1 overflow-y-auto overscroll-none border-border border-l pl-3 pr-2 focus-visible:outline-none"
          tabIndex={0}
        >
          {children}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
