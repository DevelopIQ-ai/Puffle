"use client";
import { useEffect, useRef, useState } from "react";
import { ClockIcon, XIcon } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/empty-state";
import { formButtonClass } from "@/components/ui/form-control";
import { FilterMenu, filterGroup } from "@/components/ui/filter-menu";
import { MutedText, PageTitle, SectionTitle } from "@/components/ui/typography";
import { Notice } from "@/components/ui/notice";
import {
  getAgentRun,
  listAgentRuns,
  type Agent,
  type AgentRun,
  type AgentRunPage,
  type AgentRunSummary,
} from "@/lib/console-api";
import {
  RunsTable,
  UsageChart,
  isActiveRun,
  usageDays,
} from "./automation-runs/index";
import { dateLabel, runFailure, runStatus } from "./automation-runs/run-status";

const ACTIVE_RUN_REFRESH_MS = 2_000;
const USAGE_PERIODS = [
  { value: "month", label: "This month" },
  { value: "week", label: "Last 7 days" },
] as const;

export function AutomationRuns({
  automation,
  initialRunsPage,
  refreshKey = 0,
  usage,
  onOpenChat,
}: {
  automation: Agent;
  initialRunsPage?: Promise<AgentRunPage>;
  refreshKey?: number;
  usage: boolean;
  onOpenChat?: (sessionId: string, run?: AgentRun) => void;
}) {
  const [runs, setRuns] = useState<AgentRunSummary[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /**
   * What went wrong opening one run, kept apart from the error the list itself
   * sets. A run that would not open must not wipe out the warning that part of
   * the history is missing, or the count above would quietly be short.
   */
  const [openError, setOpenError] = useState<string | null>(null);
  /**
   * Whether the last read failed while usage was completing its period. It
   * holds that reading, because a page that failed leaves the cursor where it
   * was and asking again at once would ask forever.
   */
  const [countFailed, setCountFailed] = useState(false);
  /**
   * A run that never reached a chat, opened in place. There is nowhere else to
   * read what it did: the chat holds the work when there is one, and when there
   * is not, this is the only record of its result.
   */
  const [result, setResult] = useState<AgentRun | null>(null);
  const [opening, setOpening] = useState(false);
  const requestId = useRef(0);
  const activeRunIds = useRef<string[]>([]);
  const [period, setPeriod] = useState("month");
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    const page = refreshKey === 0 && initialRunsPage ? initialRunsPage : listAgentRuns(automation.agentId);
    void page
      .then((page) => {
        if (live) {
          setRuns(page.runs);
          setCursor(page.nextCursor);
          setCountFailed(false);
        }
      })
      .catch(() => {
        if (live) {
          setError("Runs could not be loaded. Try again.");
          setCountFailed(true);
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
      requestId.current++;
    };
  }, [automation.agentId, initialRunsPage, refreshKey]);
  const hasActiveRun = runs.some(isActiveRun);
  activeRunIds.current = runs.filter(isActiveRun).map((item) => item.runId);
  useEffect(() => {
    let live = true;
    let reading = false;
    const refresh = async () => {
      if (reading) return;
      reading = true;
      try {
        const [page, activeRuns] = await Promise.all([
          listAgentRuns(automation.agentId),
          Promise.all(
            activeRunIds.current.map((runId) =>
              getAgentRun(automation.agentId, runId).catch(() => null),
            ),
          ),
        ]);
        if (!live) return;
        const refreshed = new Set(page.runs.map((item) => item.runId));
        const refreshedActive = new Map(
          activeRuns
            .filter((item): item is AgentRun => item !== null)
            .map((item) => [item.runId, item]),
        );
        setRuns((current) => [
          ...page.runs,
          ...current
            .filter((item) => !refreshed.has(item.runId))
            .map((item) => refreshedActive.get(item.runId) ?? item),
        ]);
      } catch {
        // Keep the last known result. The next tick or focus retries the read.
      } finally {
        reading = false;
      }
    };
    const timer = hasActiveRun
      ? window.setInterval(() => void refresh(), ACTIVE_RUN_REFRESH_MS)
      : null;
    const onFocus = () => void refresh();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      live = false;
      if (timer !== null) window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [automation.agentId, hasActiveRun, refreshKey]);
  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const page = await listAgentRuns(automation.agentId, cursor ?? undefined);
      setRuns((items) =>
        cursor
          ? [
              ...items,
              ...page.runs.filter(
                (item) =>
                  !items.some((existing) => existing.runId === item.runId),
              ),
            ]
          : page.runs,
      );
      setCursor(page.nextCursor);
      setCountFailed(false);
    } catch {
      setError("Runs could not be loaded. Try again.");
      setCountFailed(true);
    } finally {
      setLoading(false);
    }
  };
  /**
   * Opening a run opens the chat it ran in. A run that never reached one has
   * nothing to open, so the list says that rather than showing an empty page.
   */
  const open = async (id: string) => {
    const request = ++requestId.current;
    setOpening(true);
    setOpenError(null);
    try {
      const detail = await getAgentRun(automation.agentId, id);
      if (request !== requestId.current) return;
      if (detail.sessionId && onOpenChat) onOpenChat(detail.sessionId, detail);
      else setResult(detail);
    } catch {
      if (request === requestId.current)
        setOpenError("This run could not be loaded. Try again.");
    } finally {
      if (request === requestId.current) setOpening(false);
    }
  };
  const since = new Date();
  if (period === "month") since.setDate(1);
  else since.setDate(since.getDate() - 6);
  since.setHours(0, 0, 0, 0);
  // Failing to open a run is something the runs list said; it has no business
  // still being on screen once usage is what is being looked at.
  useEffect(() => setOpenError(null), [usage]);
  const periodRuns = runs.filter((item) => new Date(item.createdAt) >= since);
  const oldestLoaded = runs.at(-1);
  /** Whether everything the period covers has been read. */
  const coversPeriod =
    cursor === null ||
    (oldestLoaded !== undefined && new Date(oldestLoaded.createdAt) < since);
  /**
   * Usage counts a period, and the endpoint can only be asked for a page at a
   * time, so while that tab is open it reads on until a page reaches past the
   * start of the period. The list itself is untouched: it still loads when the
   * button at its end is pressed, and never on its own.
   */
  useEffect(() => {
    if (!usage || loading || coversPeriod || countFailed) return;
    void load();
    // `load` is rebuilt every render; what has been read decides this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usage, loading, coversPeriod, countFailed]);
  return (
    <div
      // Every tab's content starts at the same place, so switching tabs does not shift it.
      className={usage ? "space-y-6 pb-8 pt-2" : "pb-8 pt-2"}
    >
      {usage && (
        <>
          <div className="flex items-center justify-between">
            <SectionTitle>Usage</SectionTitle>
            <FilterMenu
              groups={[filterGroup({ label: "Period", options: USAGE_PERIODS, value: period, onValueChange: setPeriod })]}
              label="Filter usage by period"
            />
          </div>
          <div>
            <PageTitle as="p">
              {periodRuns.length}{" "}
              <MutedText as="span">
                runs {period === "month" ? "this month" : "in the last 7 days"}{coversPeriod ? "" : " so far"}
              </MutedText>
            </PageTitle>
            {/* Until the period is covered the count is drawn from what has
                been read, and says so. A partial number that says it is partial
                is not a wrong one. */}
            {!coversPeriod && (
              <MutedText className="mt-0.5">
                {countFailed
                  ? "Older runs could not be read, so they are not counted."
                  : "Counting the rest of the period..."}
              </MutedText>
            )}
            <MutedText className="mt-0.5">Per-agent cost is not available yet.</MutedText>
          </div>
          <UsageChart days={usageDays(since, periodRuns)} />
          <SectionTitle as="h3">Recent runs</SectionTitle>
        </>
      )}
      {error && (
        <Notice
          actions={[{ label: "Try again", onClick: () => { setCountFailed(false); void load(); } }]}
          className="my-4"
          tone="error"
        >
          {error}
        </Notice>
      )}
      {openError && <Notice className="my-4" tone="error">{openError}</Notice>}
      {/* A run that never reached a chat, read where it sits in the list. Not a
          dialog: it takes nothing over, and the list stays where it was. */}
      {result !== null && (
        <section
          aria-label={`Result of the run on ${dateLabel(result.createdAt)}`}
          className="mb-2 rounded-[10px] border border-[#E9E9E9] p-4 dark:border-border"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <SectionTitle as="h3">Ran {dateLabel(result.createdAt)}</SectionTitle>
              <MutedText className="mt-0.5 capitalize">{runStatus(result)}</MutedText>
            </div>
            <button
              aria-label="Close this result"
              className="cursor-pointer rounded-md p-1 text-[#7A7979] hover:bg-[var(--hover,rgba(15,18,25,0.04))] dark:text-muted-foreground"
              onClick={() => setResult(null)}
              type="button"
            >
              <XIcon className="size-4" />
            </button>
          </div>
          {runFailure(result) !== null && (
            <Notice className="mt-2" tone="error">{runFailure(result)}</Notice>
          )}
          {result.modelNotice && <Notice className="mt-2" tone="info">{result.modelNotice}</Notice>}
          {result.finalOutput ? (
            <p className="mt-2 whitespace-pre-wrap text-body text-[#3F3F3F] dark:text-foreground">
              {result.finalOutput}
            </p>
          ) : (
            <MutedText className="mt-2">This run recorded no output.</MutedText>
          )}
          <MutedText className="mt-2">This run has no chat of its own.</MutedText>
        </section>
      )}
      {loading && runs.length === 0 ? (
        <RunsTable loading onOpen={() => {}} runs={[]} />
      ) : runs.length === 0 && !error ? (
        <EmptyState
          description="When this agent's trigger fires, its runs will appear here."
          icon={<ClockIcon />}
          title="No runs yet"
        />
      ) : (
        <RunsTable
          busy={opening}
          onOpen={(runId) => void open(runId)}
          runs={usage ? periodRuns : runs}
        />
      )}
      {cursor && (
        <div className="p-4 text-center">
          <button className={formButtonClass} disabled={loading} onClick={() => void load()} type="button">
            {loading ? "Loading..." : "Load more runs"}
          </button>
        </div>
      )}
    </div>
  );
}
