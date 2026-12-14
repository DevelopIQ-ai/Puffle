"use client";

import { Fragment } from "react";
import { ChevronRightIcon } from "@/components/ui/icons";
import { cn } from "@/lib/utils";

export interface BreadcrumbStep {
  label: string;
  /** Goes back to this step. The last step is where you are, so it has none. */
  onClick?: () => void;
}

/**
 * The trail above a pane's heading: Automations > Directory.
 *
 * It keeps its height whether or not there is a trail to show, so a page and
 * the page inside it put their headings in the same place and nothing shifts
 * when you go in or come back out.
 */
export function PaneBreadcrumb({ steps, className }: { steps: BreadcrumbStep[]; className?: string }) {
  const empty = steps.length === 0;
  return (
    <nav
      aria-hidden={empty || undefined}
      aria-label={empty ? undefined : "Breadcrumb"}
      className={cn("flex h-5 min-w-0 items-center gap-1.5", className)}
    >
      {steps.map((step, index) => {
        const last = index === steps.length - 1;
        return (
          <Fragment key={`${step.label}-${index}`}>
            {index > 0 && <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />}
            {last || step.onClick === undefined ? (
              <span
                aria-current={last ? "page" : undefined}
                className="truncate text-action text-[#3F3F3F] dark:text-foreground"
              >
                {step.label}
              </span>
            ) : (
              <button
                className="shrink-0 cursor-pointer text-body text-[#7A7979] transition-colors hover:text-foreground dark:text-muted-foreground"
                onClick={step.onClick}
                type="button"
              >
                {step.label}
              </button>
            )}
          </Fragment>
        );
      })}
    </nav>
  );
}
