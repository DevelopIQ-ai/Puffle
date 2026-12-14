"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";
import { PageTitle, SubtitleText } from "@/components/ui/typography";

/**
 * A band that reaches both edges of the pane, stretched past the layout's own
 * padding and asking for it back inside, so what sits in it still lines up
 * with the text above.
 */
export const paneBleed = "mx-[calc(var(--pane-gutter,2.5rem)*-1)] px-[var(--pane-gutter,2.5rem)]";

/**
 * The Agents page's column: the whole width, nearer the edges than other
 * pages. The page and the shape it waits in both take it from here, so
 * nothing moves when one becomes the other.
 */
export const agentsLayout = "[--pane-gutter:16px] [&>.pane-with-error]:!max-w-none [&>.pane-with-error]:!w-full [&>.pane-with-error]:!flex-1";

/** The same band with the line under it that separates a pane's parts. */
export const paneRule = `${paneBleed} border-b border-[#E9E9E9] dark:border-border`;

export interface PaneHeaderProps {
  title: string;
  /** One line saying what this pane is for, directly under the title. */
  subtitle: string;
  /** A short count shown beside the title, such as "2 of 4 connected". */
  summary?: string;
  /** The pane's one primary action, rendered at the end of the title row. */
  action?: ReactNode;
  /** Lets a first-run tip point at this header's title. */
  tour?: string;
}

/**
 * The top of a sidebar page, the same on Plugins, Drives and Skills: the title
 * row (one height, with or without an action), the subtitle, then one row with
 * the search taking the free width and the page's filters on its right.
 *
 * The page scrolls on the app's own scrollbar (`.main`), and this band sticks
 * to its top while the list scrolls under it. The page drops `.layout`'s own
 * top padding and the band carries those 40px itself, so it starts at the very
 * top of the scroll and is pinned from the first frame without being pulled up
 * past anything. Its height is published as `--pane-top-height` for the
 * scroller's `scroll-padding-top`, so a row scrolled into view (by focus, or by
 * a script) stops below the band instead of under it.
 */
export function PaneTop({ search, filters, ...header }: PaneHeaderProps & { search?: ReactNode; filters?: ReactNode }) {
  const band = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = band.current;
    const scroller = element?.closest<HTMLElement>(".main");
    if (!element || !scroller || typeof ResizeObserver === "undefined") return;
    const publish = () => scroller.style.setProperty("--pane-top-height", `${element.offsetHeight}px`);
    publish();
    const observer = new ResizeObserver(publish);
    observer.observe(element);
    return () => {
      observer.disconnect();
      scroller.style.removeProperty("--pane-top-height");
    };
  }, []);
  return (
    <div className="pane-top sticky top-0 z-20 bg-background pt-10 pb-4" data-slot="pane-top" ref={band}>
      <PaneHeader {...header} />
      {(search !== undefined || filters !== undefined) && (
        <div className="pane-top-controls -mt-3 flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
          <div className="min-w-0 flex-1">{search}</div>
          {filters !== undefined && <div className="flex shrink-0 items-center justify-end gap-2">{filters}</div>}
        </div>
      )}
    </div>
  );
}

/**
 * The heading every config pane opens with. Keeping it in one place is what
 * makes Channels, Skills and Connections read as three views of one console
 * rather than as three pages that happen to be next to each other.
 */
export function PaneHeader({ title, subtitle, summary, action, tour }: PaneHeaderProps) {
  return (
    <header className="pane-head">
      <div className="pane-head-row">
        <PageTitle>{tour === undefined ? title : <span data-tour={tour}>{title}</span>}</PageTitle>
        {summary !== undefined && <span className="pane-summary">{summary}</span>}
        {action !== undefined && <div className="pane-head-action">{action}</div>}
      </div>
      <SubtitleText className="mt-1">{subtitle}</SubtitleText>
    </header>
  );
}
