"use client";

import { useEffect, useRef, useState } from "react";
import { recoverAgentBrowser, type Agent } from "@/lib/console-api";
import { Modal } from "@/components/ui/modal";
import { automationButton } from "./automation-settings";
import { ComputerScreen } from "./computer-screen";

export function BrowserSessionRecoveryDialog({ agent, onClose, onRecovered }: { agent: Agent; onClose: () => void; onRecovered: (agent: Agent) => void }) {
  const [privateSignInRequired, setPrivateSignInRequired] = useState(false);
  const [computerUrl, setComputerUrl] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [confirmedOrigin, setConfirmedOrigin] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const controller = useRef<AbortController | null>(null);
  const recovered = useRef(onRecovered);
  recovered.current = onRecovered;
  const token = agent.health?.browserSession?.failureToken;
  useEffect(() => {
    if (!token) return;
    setBusy(true);
    setError(null);
    setPrivateSignInRequired(false);
    setComputerUrl(null);
    setConfirmed(false);
    setConfirmedOrigin(null);
    const abort = new AbortController();
    controller.current = abort;
    void recoverAgentBrowser(agent.agentId, token, "open", abort.signal).then(result => {
      if (!abort.signal.aborted) {
        setPrivateSignInRequired(result.privateSignInRequired === true);
        setComputerUrl(result.computerUrl ?? null);
      }
    }).catch(() => {
      if (!abort.signal.aborted) setError("The sign-in browser is not available. Close this window and try again.");
    }).finally(() => { if (!abort.signal.aborted) setBusy(false); });
    return () => { abort.abort(); controller.current?.abort(); };
  }, [agent.agentId, token]);
  useEffect(() => {
    if (!privateSignInRequired || !token || agent.health?.browserSession?.outcomeUnknown) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      try {
        const result = await recoverAgentBrowser(agent.agentId, token, "confirm", abort.signal);
        if (abort.signal.aborted) return;
        if (result.agent) { recovered.current(result.agent); return; }
      } catch { /* Sign-in may still be in progress. Keep checking without replaying website work. */ }
      if (!abort.signal.aborted) timer = setTimeout(() => void check(), 4_000);
    };
    timer = setTimeout(() => void check(), 4_000);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [agent.agentId, token, privateSignInRequired, agent.health?.browserSession?.outcomeUnknown]);
  const confirm = async () => {
    if (busy || !token || (!privateSignInRequired && (!computerUrl || !confirmed))) return;
    setBusy(true);
    setError(null);
    const abort = new AbortController();
    controller.current = abort;
    try {
      const result = await recoverAgentBrowser(agent.agentId, token, "confirm", abort.signal, confirmedOrigin ?? undefined);
      if (!abort.signal.aborted) {
        if (result.agent) onRecovered(result.agent);
        else if (result.originConfirmationRequired) {
          setConfirmedOrigin(result.originConfirmationRequired);
          setConfirmed(false);
        }
        else setError("Sign-in has not been confirmed. Finish signing in on the website.");
      }
    } catch {
      if (!abort.signal.aborted) setError(privateSignInRequired
        ? "Sign-in could not be verified. Finish signing in on the website."
        : "Sign-in could not be verified. Open the account menu so Sign out is visible. Check the website and account. Then try again.");
    } finally { if (!abort.signal.aborted) setBusy(false); }
  };
  const origin = agent.health?.browserSession?.origin;
  return <Modal
    className={`max-h-[95vh] overflow-y-auto ${privateSignInRequired ? "sm:max-w-sm" : "sm:max-w-xl"}`}
    description={<>
      {origin ? `The saved sign-in for ${origin} needs attention. ` : "This saved website sign-in needs attention. "}
      {privateSignInRequired
        ? "Sign in using the card in your chat. Puffle checks automatically."
        : "Sign in to the intended website account in this browser. Check its Profile or Settings if needed to confirm the account."}
    </>}
    layout="stack"
    onClose={onClose}
    title={privateSignInRequired ? "Sign in" : "Sign in again"}
  >
      {privateSignInRequired && <a className={automationButton} href="/" target="_blank" rel="noopener noreferrer">Sign in</a>}
      {computerUrl && <div className="relative flex h-[55vh] w-full flex-col overflow-hidden rounded border">
        <ComputerScreen url={computerUrl} onDisconnect={() => setError("The browser disconnected. Close this window and try again.")} />
      </div>}
      {confirmedOrigin && <p role="status">Sign-in returned to {confirmedOrigin}. Check the website and account before recovery.</p>}
      {!privateSignInRequired && computerUrl && !agent.health?.browserSession?.outcomeUnknown && <label className="flex items-start gap-2">
        <input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
        {confirmedOrigin ? `I checked ${confirmedOrigin} in this browser. It uses the intended website account.` : "I checked this browser. It uses the intended website account."}
      </label>}
      {agent.health?.browserSession?.outcomeUnknown
        ? <p role="status">A website action may already have happened. This run stays blocked until its outcome is verified with a read-only check. Do not repeat the failed run.</p>
        : null}
      {!privateSignInRequired && <button type="button" className={automationButton} disabled={busy || !computerUrl || !confirmed || agent.health?.browserSession?.outcomeUnknown === true} onClick={() => void confirm()}>
        {busy ? "Continuing..." : "Continue"}
      </button>}
      {busy && <p role="status">Preparing sign-in...</p>}
      {error && <p role="alert">{error}</p>}
  </Modal>;
}
