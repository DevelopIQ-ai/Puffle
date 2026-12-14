"use client";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ThinkingVerb } from "./thinking-verb";
import { workedLabel, workingLabel } from "@/lib/activity";
import { cn } from "@/lib/utils";
import { AGENT_BUBBLE, AGENT_BUBBLE_WIDTH, useChatAppearance } from "./chat-appearance";
import { ChevronRightIcon } from "@/components/ui/icons";
import { useStickToBottomContext } from "use-stick-to-bottom";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** One stable surface for the whole turn, including work that ends without text. */
export function TurnActivity({ leading, running, waiting = false, showCurrent = true, seconds, startedAt, pausedAt, status, current, actions, initialOpen, onOpenChange, children }: {
  /** Shown before the toggle, such as Puffle's mark. */
  leading?: ReactNode;
  running: boolean;
  /** The turn is parked on the person: nothing is working, so nothing moves. */
  waiting?: boolean;
  showCurrent?: boolean;
  seconds?: number;
  /** When the turn began, so a live turn can say how long it has been working. */
  startedAt?: number;
  /** When a wait on the person that the stream has not closed yet began; the count holds there. */
  pausedAt?: number;
  status?: string;
  current?: string;
  actions?: ReactNode;
  initialOpen: boolean;
  onOpenChange: (open: boolean) => void;
  /** Construct the work trace only while it is expanded. */
  children?: () => ReactNode;
}) {
  const [open, setOpen] = useState(initialOpen);
  const live = running && !waiting;
  // In an agent's conversation the work is a card of its own.
  const card = useChatAppearance() === "agent";
  const elapsed = useLiveSeconds(live && !card ? startedAt : undefined, pausedAt);
  const lastElapsed = useRef<number | undefined>(undefined);
  if (live && elapsed !== undefined) lastElapsed.current = elapsed;
  const { stopScroll } = useStickToBottomContext();
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const wasLive = useRef(live);
  const wasRunning = useRef(running);
  // Like Devin, a turn the person stopped keeps its steps as they were, even when the stop lands after the fold.
  const halted = !card && (status === "stopped" || status === "cancelled");
  const openAtEnd = useRef<boolean | undefined>(undefined);
  useLayoutEffect(() => {
    // Done or parked on the person, the steps fold away under their summary.
    const ended = wasRunning.current && !running;
    const stopped = (wasLive.current && !live) || ended;
    const resumed = !wasLive.current && live;
    wasLive.current = live;
    wasRunning.current = running;
    if (ended) openAtEnd.current = open;
    if (resumed) openAtEnd.current = undefined;
    if ((stopped && !halted) || resumed) {
      setOpen(resumed);
      onOpenChange(resumed);
    }
  }, [live, running, halted, open, onOpenChange]);
  useLayoutEffect(() => {
    if (!halted || openAtEnd.current === undefined) return;
    const restore = openAtEnd.current;
    openAtEnd.current = undefined;
    setOpen(restore);
    onOpenChange(restore);
  }, [halted, onOpenChange]);
  useLayoutEffect(() => {
    if (open && following.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [children, open]);
  const terminal = running || status === "failed" ? "Work details"
    : card && (status === "stopped" || status === "cancelled") ? "Work stopped"
    : (seconds ?? (halted ? lastElapsed.current : undefined)) === undefined ? "Work details"
    : workedLabel(seconds ?? lastElapsed.current!);
  const disclosureLabel = `${open ? "Hide" : "Show"} work details${terminal === "Work details" ? "" : `, ${terminal}`}`;

  return <Collapsible open={open} onOpenChange={(nextOpen) => { stopScroll(); openAtEnd.current = undefined; setOpen(nextOpen); onOpenChange(nextOpen); }}
    // The toggle carries its own vertical padding, so a closed card is as tall as a one-line reply.
    className={cn("mb-0 w-full min-w-0", card && cn(AGENT_BUBBLE, AGENT_BUBBLE_WIDTH, "py-[5px]", !open && !actions && "w-fit"))}
    data-agent-bubble={card ? "" : undefined} data-turn-activity="">
    {/* What the person acts on comes first, so the work that follows it reads below it. */}
    {actions && <div className={cn("mb-2 flex flex-col gap-2", card && "mt-1.5 mb-1")} data-activity-actions="">{actions}</div>}
    {/* Toggle row with its leading mark. */}
    <div className="flex min-w-0 items-center gap-2" data-activity-toggle="">
      {leading}
      {live && !card ? (
        // Like Devin, a live turn's work is one ticking header with its steps open below it;
        // what Puffle is doing right now is the status line at the bottom of the chat.
        <CollapsibleTrigger aria-label={disclosureLabel}
          className="worked-toggle flex w-auto min-w-0 items-center gap-1.5 rounded-md py-1 text-[13px] font-normal leading-[18px] text-[rgb(25_25_25/0.56)] transition-colors hover:text-foreground dark:text-foreground/[0.56]" title={disclosureLabel}>
          <ChevronRightIcon className={`size-4 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          <span className="truncate" data-working-for="">{workingLabel(elapsed)}</span>
        </CollapsibleTrigger>
      ) : !live || !showCurrent ? (
        <CollapsibleTrigger aria-label={disclosureLabel}
          className={cn("worked-toggle flex w-auto min-w-0 items-center gap-1.5 rounded-md py-1 transition-colors hover:text-foreground", card ? "text-muted-foreground text-body" : "text-[13px] font-normal leading-[18px] text-[rgb(25_25_25/0.56)] dark:text-foreground/[0.56]")} title={disclosureLabel}>
          <ChevronRightIcon className={`size-4 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
          <span className="truncate">{terminal}</span>
        </CollapsibleTrigger>
      ) : (
        <CollapsibleTrigger aria-label={disclosureLabel} className="worked-toggle flex min-w-0 flex-1 items-center gap-2 py-1 text-muted-foreground text-body transition-colors hover:text-foreground">
          <TurnActivityCurrent current={current} waiting={waiting} />
          <ChevronRightIcon className={`size-4 shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        </CollapsibleTrigger>
      )}
    </div>
    <CollapsibleContent>
      <div ref={scroll} role="region" aria-label="Agent work" tabIndex={0}
        onScroll={() => { const node = scroll.current; if (node) following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24; }}
        className={cn("mt-2 flex max-h-[min(32rem,60vh)] flex-col gap-2 overflow-y-auto overscroll-none border-l border-border pl-3 pr-2 text-body focus-visible:outline-2 focus-visible:outline-ring", card && "mb-1.5")}>
        {open ? children?.() : null}
      </div>
    </CollapsibleContent>
  </Collapsible>;
}

export function TurnActivityCurrent({ current, waiting = false }: { current?: string; waiting?: boolean }) {
  const card = useChatAppearance() === "agent";
  return <span className={card ? "min-w-0 overflow-hidden" : undefined} role="status">{waiting
    ? <span className={card ? "max-w-full truncate align-bottom" : undefined}>{current ?? "Working"}</span>
    : current === undefined
      ? <ThinkingVerb className={card ? "max-w-full truncate align-bottom" : undefined} />
      : <span className={card ? "max-w-full truncate align-bottom" : undefined}>{current}</span>}</span>;
}

function useLiveSeconds(startedAt: number | undefined, pausedAt?: number): number | undefined {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === undefined || Number.isNaN(startedAt) ? undefined : Math.max(0, Math.floor(((pausedAt ?? now) - startedAt) / 1_000));
}
