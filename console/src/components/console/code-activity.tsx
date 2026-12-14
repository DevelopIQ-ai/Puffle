"use client";

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDownIcon } from "@/components/ui/icons";
import { commandView, diffView, findToolCallDetails, hasCodeDetails, isShellTool, type CommandView, type DiffView, type ToolCallDetails } from "@/lib/code-activity";
import type { SessionToken } from "@/lib/eve-chat";
import { cn } from "@/lib/utils";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

/** Where a settled card reads its call back from. */
export const ToolCallDetailsContext = createContext<{ sessionId?: string; getToken?: SessionToken }>({});

interface CodeActivityProps {
  toolName: string;
  callId?: string;
  input: unknown;
  output?: unknown;
  /** The row's own label, which opens and closes the card. */
  summary: ReactNode;
}

/**
 * A command or file change as a row that opens into a card: the command and
 * what it printed, or the change as a numbered diff.
 */
export function CodeActivity({ toolName, callId, input, output, summary }: CodeActivityProps) {
  const { sessionId, getToken } = useContext(ToolCallDetailsContext);
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<ToolCallDetails | null | undefined>(undefined);
  const local = hasCodeDetails(toolName, input, output);
  const lookup = open && !local && loaded === undefined && callId !== undefined && sessionId !== undefined && getToken !== undefined;

  useEffect(() => {
    if (!lookup) return;
    const controller = new AbortController();
    void findToolCallDetails({ sessionId, callIds: [callId], token: getToken, signal: controller.signal })
      .then(found => { if (!controller.signal.aborted) setLoaded(found.get(callId) ?? null); })
      .catch(() => { if (!controller.signal.aborted) setLoaded(null); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookup, sessionId, callId]);

  const details = local ? { input, output } : loaded ? { input: loaded.input ?? input, output: loaded.output ?? output } : undefined;
  const shell = isShellTool(toolName);
  const viewInput = details?.input ?? input;
  const viewOutput = details?.output ?? output;
  const hasDetails = details !== undefined;
  const view = useMemo(
    () => !open ? undefined : shell ? commandView(viewInput, viewOutput) : hasDetails ? diffView(toolName, viewInput, viewOutput) : undefined,
    [open, shell, hasDetails, toolName, viewInput, viewOutput]
  );
  const missing = !local && (loaded === null || (open && (callId === undefined || sessionId === undefined || getToken === undefined)));

  return (
    <Collapsible className="not-prose min-w-0 basis-full" open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className="group flex min-w-0 max-w-full items-baseline gap-1.5 text-left">
        {summary}
        <ChevronDownIcon className="size-3.5 shrink-0 self-center text-muted-foreground/70 transition group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="overflow-hidden">
        <div className="mt-1.5">
          {shell
            ? <CommandCard view={view as CommandView | undefined} pending={details === undefined ? missing ? "Its output is no longer available." : "Loading output…" : undefined} />
            : hasDetails ? <DiffCard view={view as DiffView | undefined} />
            : <p className="text-caption text-muted-foreground" role="status">{missing ? "The details of this step are no longer available." : "Loading…"}</p>}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function CommandCard({ view, pending }: { view: CommandView | undefined; pending?: string }) {
  if (view === undefined) return <p className="text-caption text-muted-foreground">No command was recorded.</p>;
  const status = view.running ? "Still running" : view.timedOut ? "Timed out" : view.exitCode === undefined ? undefined : `Exit ${view.exitCode}`;
  return (
    <section aria-label="Command" className="max-h-96 overflow-auto bg-muted/40 px-3 py-2 font-mono text-caption leading-relaxed">
      <pre className="whitespace-pre-wrap break-words text-muted-foreground"><span aria-hidden className="select-none">$ </span><code>{view.command}</code></pre>
      {view.output
        ? <pre aria-label="Output" className="whitespace-pre-wrap break-words text-foreground"><code>{view.truncated && "…\n"}{view.output}</code></pre>
        : <p className="text-muted-foreground" role={pending === undefined ? undefined : "status"}>{pending ?? "No output"}</p>}
      {status !== undefined && <p className={cn("text-muted-foreground", view.exitCode !== undefined && view.exitCode !== 0 && "text-destructive")}>{status}</p>}
    </section>
  );
}

function DiffCard({ view }: { view: DiffView | undefined }) {
  if (view === undefined) return <p className="text-caption text-muted-foreground">No change was recorded.</p>;
  if (view.failed !== undefined) return <p className="text-caption text-muted-foreground">Nothing was changed: {view.failed}</p>;
  return (
    <section aria-label={`Changes to ${view.path}`} className="text-caption">
      <header className="flex min-w-0 items-center gap-2 py-1">
        <span className="min-w-0 truncate font-mono text-muted-foreground" title={view.path}>{view.path}</span>
        <span className="ml-auto shrink-0 font-mono">
          <span className="text-emerald-600 dark:text-emerald-400">+{view.added}</span>{" "}
          <span className="text-red-600 dark:text-red-400">-{view.removed}</span>
        </span>
      </header>
      <div className="max-h-96 overflow-auto font-mono leading-relaxed">
        <table className="w-full border-collapse">
          <tbody>
            {view.lines.map((line, index) => line.kind === "gap" ? (
              <tr key={index} className="bg-muted/40"><td colSpan={2} className="select-none px-3 text-muted-foreground">⋯</td></tr>
            ) : (
              <tr key={index} data-diff-line={line.kind} className={cn(
                line.kind === "added" && "bg-emerald-500/15",
                line.kind === "removed" && "bg-red-500/15"
              )}>
                <td className={cn("w-0 select-none whitespace-nowrap border-l-2 pr-3 pl-2 text-right align-top text-muted-foreground/70",
                  line.kind === "added" ? "border-emerald-500" : line.kind === "removed" ? "border-red-500" : "border-transparent")}>
                  {line.kind === "added" ? line.newLine : line.oldLine}
                </td>
                <td className={cn("whitespace-pre-wrap break-all pr-3 align-top",
                  line.kind === "removed" ? "text-red-700 dark:text-red-300" : "text-foreground")}>{line.text || " "}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {view.truncated && <p className="py-1 text-muted-foreground">Showing the first {view.lines.length} lines.</p>}
    </section>
  );
}
