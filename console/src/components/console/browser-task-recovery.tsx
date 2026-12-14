"use client";

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { continueAgentBrowserTask, findAgentBrowserTask, getAgent, getAgentRun, type Agent } from "@/lib/console-api";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { composerColumn } from "./chat-column";

type Attempt = { runId: string; continuationRunId: string; failureToken: string };
type PendingRequest = { requestId: string; failureToken: string };
const LegacyBrowserRecovery = lazy(() => import("./agent-browser-recovery").then(module => ({ default: module.BrowserSessionRecoveryDialog })));

function savedAttempt(key: string, token: string | undefined): Attempt | null {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(key) ?? "null");
    return typeof value?.runId === "string" && typeof value?.continuationRunId === "string" && typeof value?.failureToken === "string"
      && (!token || token === value.failureToken) ? value : null;
  } catch { return null; }
}

/** One action continues the task. A verified login alone is never completion. */
export function BrowserTaskRecoveryCard({ agent, onHelp, onHealthChange }: { agent: Agent; onHelp?: () => void; onHealthChange?: (agent: Agent) => void }) {
  const token = agent.health?.browserSession?.failureToken;
  const storageKey = `puffle:browser-task:${agent.agentId}`;
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [restored, setRestored] = useState(false);
  const [status, setStatus] = useState<"idle" | "starting" | "checking" | "continuing" | "complete" | "failed">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [signInRequired, setSignInRequired] = useState(false);
  const [legacy, setLegacy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const requestId = useRef(crypto.randomUUID());
  const healthChange = useRef(onHealthChange);
  healthChange.current = onHealthChange;
  useEffect(() => {
    const saved = savedAttempt(storageKey, token);
    setAttempt(saved); setStatus(saved ? "checking" : "idle"); setRestored(true);
    try {
      const pending = JSON.parse(window.sessionStorage.getItem(`${storageKey}:request`) ?? "null");
      if (typeof pending?.failureToken === "string" && (!token || pending.failureToken === token) && typeof pending.requestId === "string") {
        requestId.current = pending.requestId;
        if (!saved) { setPending(pending); setStatus("checking"); }
      }
    } catch { /* Server deduplication still applies. */ }
  // A changed failure is handled below; reloading restores the accepted work once.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);
  useEffect(() => {
    if (token && (attempt || pending) && token !== (attempt ?? pending)?.failureToken) {
      controller.current?.abort(); controller.current = null;
      setAttempt(null); setPending(null); setStatus("idle"); setMessage(null); setSignInRequired(false);
      requestId.current = crypto.randomUUID();
      try { window.sessionStorage.removeItem(storageKey); window.sessionStorage.removeItem(`${storageKey}:request`); } catch { /* The server still verifies the current blocker. */ }
    }
  }, [token, attempt, pending, storageKey]);
  useEffect(() => {
    if (!pending || attempt || controller.current && !controller.current.signal.aborted) return;
    const abort = new AbortController();
    void findAgentBrowserTask(agent.agentId, pending.failureToken, pending.requestId, abort.signal).then(found => {
      if (abort.signal.aborted) return;
      if (found.attempt) {
        const tracked = { ...found.attempt, failureToken: pending.failureToken };
        setAttempt(tracked); setPending(null); setStatus("checking");
        try { window.sessionStorage.setItem(storageKey, JSON.stringify(tracked)); window.sessionStorage.removeItem(`${storageKey}:request`); }
        catch { /* The pending request can still be looked up after reload. */ }
      } else {
        setStatus("failed"); setMessage("Puffle hasn’t confirmed this request. Try again.");
      }
    }).catch(() => {
      if (!abort.signal.aborted) { setStatus("failed"); setMessage("Puffle couldn’t check the task. Try again."); }
    });
    return () => abort.abort();
  }, [agent.agentId, pending, attempt, storageKey]);
  useEffect(() => () => controller.current?.abort(), [agent.agentId]);
  useEffect(() => {
    if (!attempt) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let verifying = true;
    const check = async () => {
      try {
        const run = await getAgentRun(agent.agentId, verifying ? attempt.runId : attempt.continuationRunId);
        if (abort.signal.aborted) return;
        if (run.status === "failed") {
          setStatus("failed"); setMessage(run.error?.message || "Puffle couldn’t finish this task. Open the browser to check it.");
          controller.current = null;
          requestId.current = crypto.randomUUID();
          setPending(null);
          try { window.sessionStorage.removeItem(`${storageKey}:request`); } catch { /* The accepted failed run remains available after reload. */ }
          return;
        }
        if (run.status === "completed") {
          if (healthChange.current) {
            const fresh = await getAgent(agent.agentId).catch(() => null);
            if (abort.signal.aborted) return;
            if (fresh) healthChange.current?.(fresh);
          }
          const occurrence = run.occurrence;
          const task = occurrence && typeof occurrence === "object" && "payload" in occurrence ? occurrence.payload : undefined;
          const completedInThisRun = task && typeof task === "object" && "continuationRunId" in task
            && task.continuationRunId === run.runId;
          if (!verifying || attempt.runId === attempt.continuationRunId || completedInThisRun) {
            setStatus("complete"); setMessage(run.finalOutput);
            setPending(null);
            try { window.sessionStorage.removeItem(storageKey); window.sessionStorage.removeItem(`${storageKey}:request`); } catch { /* Completion is already durable. */ }
            return;
          }
          verifying = false;
          setStatus("continuing");
        }
        timer = setTimeout(() => void check(), 2_000);
      } catch {
        if (!abort.signal.aborted) {
          // The accepted attempt is durable. A lost poll must never send it again.
          setMessage("Puffle is still working. Checking for an update…");
          timer = setTimeout(() => void check(), 5_000);
        }
      }
    };
    void check();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [agent.agentId, attempt, storageKey]);
  const start = async () => {
    const failureToken = token ?? pending?.failureToken;
    if (!agent.enabled || !failureToken || controller.current && !controller.current.signal.aborted || status === "complete") return;
    const abort = new AbortController();
    controller.current = abort;
    setAttempt(null);
    try { window.sessionStorage.removeItem(storageKey); } catch { /* The server deduplicates the new request. */ }
    setStatus("starting"); setMessage(null); setSignInRequired(false);
    const requested = { requestId: requestId.current, failureToken };
    setPending(requested);
    try { window.sessionStorage.setItem(`${storageKey}:request`, JSON.stringify(requested)); }
    catch { /* Active requests are also deduplicated on the server. */ }
    try {
      const accepted = await continueAgentBrowserTask(agent.agentId, failureToken, requestId.current, abort.signal);
      if (!abort.signal.aborted) {
        const tracked = { ...accepted, failureToken };
        setAttempt(tracked); setPending(null); setStatus("checking");
        try { window.sessionStorage.setItem(storageKey, JSON.stringify(tracked)); window.sessionStorage.removeItem(`${storageKey}:request`); } catch { /* The accepted run remains server-deduplicated. */ }
      }
    } catch (cause) {
      if (!abort.signal.aborted) {
        const code = cause !== null && typeof cause === "object" && "details" in cause
          ? (cause.details as { error?: string } | undefined)?.error : undefined;
        const legacyRequired = code === "agent_browser_legacy_required";
        const needsSignIn = code === "agent_browser_sign_in_verification_required";
        setSignInRequired(needsSignIn);
        if (needsSignIn || legacyRequired) {
          setPending(null);
          try { window.sessionStorage.removeItem(`${storageKey}:request`); } catch {}
        }
        setStatus(legacyRequired ? "idle" : "failed");
        if (legacyRequired) setLegacy(true);
        else setMessage(needsSignIn ? "Sign in to this website, then try Continue." : "Puffle couldn’t start. Try again.");
        controller.current = null;
      }
    }
  };
  if (!token && !attempt && !pending) return null;
  const busy = status === "starting" || status === "checking" || status === "continuing";
  return <section aria-label="Continue unfinished task" className={cn(composerColumn, "shrink-0 pb-3")}>
    <div className="grid gap-3 rounded-lg border border-input bg-card p-4 text-body">
      <p className="font-medium">{agent.name}</p>
      <p role="status">{!agent.enabled ? "This task is turned off." : status === "complete" ? "The task is finished."
        : status === "starting" ? "Starting…" : status === "checking" ? "Checking where Puffle left off…"
        : status === "continuing" ? "Finishing your task…" : "Puffle couldn’t finish the work you asked for."}</p>
      {message && <p className="break-words text-muted-foreground" role={status === "failed" ? "alert" : undefined}>{message}</p>}
      {!busy && status !== "complete" && <div className="flex gap-2">
        {(token || pending) && agent.enabled && <Button disabled={!restored} onClick={() => void start()}>Continue</Button>}
        {status === "failed" && onHelp && <Button variant="outline" onClick={onHelp}>{signInRequired ? "Sign in" : "Get help"}</Button>}
      </div>}
    </div>
    {legacy && <Suspense fallback={<p role="status">Opening the browser…</p>}>
      <LegacyBrowserRecovery agent={agent} onClose={() => setLegacy(false)} onRecovered={repaired => {
        setLegacy(false); setMessage("Website access is restored. Review the unfinished task before continuing.");
        healthChange.current?.(repaired);
        window.dispatchEvent(new Event("focus"));
      }} />
    </Suspense>}
  </section>;
}
