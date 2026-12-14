"use client";

import { useEffect, useRef, useState } from "react";
import { PlayIcon } from "@/components/ui/icons";
import { ActionButton } from "@/components/ui/action-button";
import { queueManualAgentRun } from "@/lib/agent-manual-run";
import { getAgentRun, getChatBootstrap, type AgentRun } from "@/lib/console-api";
import { pathForAutomation } from "@/lib/console-routes";

export function AgentRunNow({ agentId, onOpenChat }: { agentId: string; onOpenChat?: (sessionId: string) => void }) {
  const busy = useRef(false);
  const live = useRef(true);
  const [state, setState] = useState<"idle" | "pending" | "accepted">("idle");
  const [acceptedRun, setAcceptedRun] = useState<AgentRun | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  useEffect(() => {
    if (!acceptedRun) return;
    let cancelled = false;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const open = async (run: AgentRun): Promise<boolean> => {
      if (run.sessionId !== null) {
        // Session attachment precedes its owner and chat-index writes.
        const chat = await getChatBootstrap(run.sessionId, abort.signal).catch(cause => {
          if (run.status !== "failed") throw cause;
          return null;
        });
        if (cancelled) return true;
        if (chat !== null && chat.chat !== null) {
          if (onOpenChat) onOpenChat(run.sessionId);
          else {
            window.history.pushState(null, "", pathForAutomation(agentId));
            window.dispatchEvent(new PopStateEvent("popstate"));
          }
          return true;
        }
        if (run.status !== "failed") return false;
      }
      if (run.status === "failed" || run.status === "completed") {
        setError(run.error?.message || "This run ended before its chat could open. Try again.");
        setAcceptedRun(null);
        setState("idle");
        return true;
      }
      return false;
    };
    const check = async (knownRun?: AgentRun) => {
      try {
        const run = knownRun ?? await getAgentRun(agentId, acceptedRun.runId);
        if (cancelled) return;
        if (await open(run)) return;
        setError(null);
      } catch {
        if (cancelled) return;
        // The run was accepted. Reading it again must never queue another run.
        setError("Run queued. Reconnecting to its chat...");
      }
      timer = setTimeout(() => void check(), 1_000);
    };
    void check(acceptedRun.sessionId === null ? undefined : acceptedRun);
    return () => { cancelled = true; abort.abort(); clearTimeout(timer); };
  }, [acceptedRun, agentId, onOpenChat]);

  async function run() {
    if (busy.current || state === "accepted") return;
    busy.current = true;
    setError(null);
    setState("pending");
    try {
      const run = await queueManualAgentRun(agentId);
      if (!live.current) return;
      setAcceptedRun(run);
      setState("accepted");
    } catch (cause) {
      if (!live.current) return;
      setError(cause instanceof Error ? cause.message : "Could not queue the run. Try again.");
      setState("idle");
    } finally {
      busy.current = false;
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <ActionButton variant="primary" onClick={() => void run()} disabled={state !== "idle"}>
        <PlayIcon aria-hidden /> {state === "accepted" ? "Opening chat..." : state === "pending" ? "Queuing run..." : "Run now"}
      </ActionButton>
      {state === "accepted" && <p className="sr-only" role="status">Opening agent chat</p>}
      {error && <p className="text-body text-destructive" role="alert">{error}</p>}
    </div>
  );
}
