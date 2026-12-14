"use client";

import { useEffect, useRef, useState } from "react";
import type { TranscriptMessage as EveMessage } from "@/lib/transcript-message";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import * as api from "@/lib/console-api";
import { lookingAtCard, useLastActivity } from "@/lib/browser-login-attention";
import { cn } from "@/lib/utils";
import { composerColumn } from "./chat-column";

/**
 * A key that changes whenever the chat's browser activity changes, or null when
 * the chat has no browser call. A stored turn keeps only the tool's activity
 * label and not its output, so the card cannot read the model's request from the
 * messages. It asks the server instead, each time this key changes.
 */
export function privateInputProbe(messages: readonly EveMessage[]): string | null {
  let calls = 0;
  let last = "";
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "dynamic-tool" || part.toolName !== "browser") continue;
      calls += 1;
      last = String(part.state);
    }
  }
  return calls === 0 ? null : `${calls}:${last}`;
}

/** The chat message that resumes the paused sign-in once the card is filled. It names the field, never the value. */
export function privateInputContinuation(label: string): string {
  return `I entered the ${label} in the private card. Continue.`;
}

/**
 * A card where the person types a value that the model asked for. Puffle never sees it.
 * After a send works, `onSent` resumes the chat, so the person does not have to tell Puffle to continue.
 */
export function PrivateInputCard({ sessionId, probe, onSent }: {
  sessionId: string;
  probe: string | null;
  onSent?: (label: string) => Promise<void>;
}) {
  const [pending, setPending] = useState<api.PrivateInputPending | null>(null);
  const [ended, setEnded] = useState<api.PrivateInputState["ended"]>(null);
  // A draft belongs to the request it was typed for. A newer request starts empty, so a value typed for one website is never sent under another request.
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<{ id: string; probe: string | null; resumed: boolean | null } | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [renewing, setRenewing] = useState(false);
  const [renewFailed, setRenewFailed] = useState<string | null>(null);
  const renewTried = useRef(new Set<string>());
  const renewedSinceActivity = useRef(false);
  // A poll that started before a send can finish after it. Its answer must not bring back a request that is already filled.
  const submittedIds = useRef(new Set<string>());
  const endedIds = useRef(new Set<string>());
  const currentRequest = useRef<string | null>(null);
  const readSequence = useRef(0);
  const appliedSequence = useRef(0);
  // The workspace removes the card when the person stops the chat. A save that finishes after that must not resume the chat.
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const applyReading = (reading: api.PrivateInputState, sequence: number) => {
    if (sequence < appliedSequence.current) return;
    appliedSequence.current = sequence;
    if (reading.pending && endedIds.current.has(reading.pending.id)) return;
    const next = reading.pending !== null && !submittedIds.current.has(reading.pending.id) ? reading.pending : null;
    currentRequest.current = next?.id ?? null;
    setPending(next);
    setEnded(reading.ended);
    if (reading.ended) endedIds.current.add(reading.ended.id);
    if (next === null) setDraft(null);
  };

  useEffect(() => {
    if (probe === null) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const read = async () => {
      const sequence = ++readSequence.current;
      try {
        const reading = await api.getPrivateInput(sessionId, abort.signal);
        if (!live) return;
        applyReading(reading, sequence);
        // The model can raise a request just after the last activity change, so keep reading. Read faster while one waits.
        timer = setTimeout(() => void read(), reading.pending !== null ? 3_000 : 8_000);
      } catch {
        if (live) timer = setTimeout(() => void read(), 5_000);
      }
    };
    void read();
    return () => { live = false; abort.abort(); clearTimeout(timer); };
  }, [sessionId, probe]);

  const renew = async (endedId: string) => {
    if (renewTried.current.has(endedId) && renewFailed !== endedId) return;
    renewTried.current.add(endedId);
    renewedSinceActivity.current = true;
    setRenewing(true); setRenewFailed(null);
    try {
      const renewed = await api.renewPrivateInput(sessionId);
      if (!mounted.current || renewed.pending === null) return;
      applyReading({ pending: renewed.pending, ended: null }, ++readSequence.current);
    } catch {
      if (mounted.current) setRenewFailed(endedId);
    } finally {
      if (mounted.current) setRenewing(false);
    }
  };
  const endedId = ended?.id ?? null;
  const startRef = useRef<() => void>(() => undefined);
  const lastActivityAt = useLastActivity(() => { renewedSinceActivity.current = false; startRef.current(); });
  useEffect(() => {
    if (endedId === null || renewTried.current.has(endedId)) { startRef.current = () => undefined; return; }
    const start = () => {
      if (renewedSinceActivity.current || renewTried.current.has(endedId)) return;
      if (!lookingAtCard(Date.now(), lastActivityAt.current, document.visibilityState === "visible")) return;
      void renew(endedId);
    };
    startRef.current = start;
    start();
    document.addEventListener("visibilitychange", start);
    return () => { startRef.current = () => undefined; document.removeEventListener("visibilitychange", start); };
  }, [endedId, sessionId]);

  const value = pending !== null && draft?.id === pending.id ? draft.text : "";
  const submit = async () => {
    if (pending === null || sending || !value.trim()) return;
    const { id, label } = pending;
    const typed = value;
    setSending(true); setError(null); setDraft(null);
    try {
      await api.submitPrivateInput(sessionId, id, typed);
      if (!mounted.current || endedIds.current.has(id) || (currentRequest.current !== null && currentRequest.current !== id)) return;
      // Only a send that worked hides the request. A poll during a slow send must keep the card, so a failure can show its error.
      submittedIds.current.add(id);
      setSent({ id, probe, resumed: onSent === undefined ? false : null }); setPending(null);
    } catch {
      // A deadline or browser stop can race the last poll. Refresh before
      // offering a retry on a card that the server has already withdrawn.
      try {
        const sequence = ++readSequence.current;
        const reading = await api.getPrivateInput(sessionId);
        if (!mounted.current) return;
        applyReading(reading, sequence);
      } catch { /* A network failure keeps the existing card for retry. */ }
      if (mounted.current) setError({ id, message: "Could not send that. Check it and try again, or ask Puffle for a new card." });
      return;
    } finally {
      setSending(false);
    }
    if (onSent === undefined || !mounted.current || endedIds.current.has(id)) return;
    // The value is saved. Only the resume can fail now, and then the person can still continue by hand.
    const resumed = await onSent(label).then(() => true, () => false);
    setSent(current => current?.id === id ? { ...current, resumed } : current);
  };

  const showSent = sent !== null && sent.probe === probe;
  const waitingForActivity = endedId !== null && renewedSinceActivity.current && !renewing && !renewTried.current.has(endedId);
  if (probe === null || (pending === null && ended === null && !showSent)) return null;
  return (
    <div className={cn(composerColumn, "shrink-0 pb-3")}>
      <section aria-label="Private input" className="grid gap-3 rounded-lg border border-input bg-card p-4 text-body text-puffle shadow-[var(--shadow-sm)]">
        {ended !== null && renewFailed !== ended.id ? (
          <div className="grid gap-3">
            <p role="status" className="text-muted-foreground">
              {ended.reason === "expired" ? "This private card expired." : "The browser closed while you were away."}
              {waitingForActivity ? " Your task is still in this chat." : <> Bringing your card back{ended.website ? ` for ${ended.website}` : ""}. This can take a minute.</>}
            </p>
            {waitingForActivity && <div className="flex justify-end">
              <Button size="sm" type="button" onClick={() => void renew(ended.id)}>Bring the card back</Button>
            </div>}
          </div>
        ) : ended !== null ? (
          <div className="grid gap-3">
            <p role="alert" className="text-muted-foreground">
              {ended.reason === "expired" ? "This private card expired." : "The browser closed."}
              {" "}We could not bring it back. Try again, or ask Puffle to start sign-in again{ended.website ? ` for ${ended.website}` : ""}.
              {" "}Your task is still in this chat.
            </p>
            <div className="flex justify-end">
              <Button size="sm" type="button" disabled={renewing} onClick={() => void renew(ended.id)}>Bring the card back</Button>
            </div>
          </div>
        ) : pending !== null ? (
          <form className="grid gap-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <label className="grid gap-1.5 text-body font-medium">
              {pending.label}
              <Input name="private-input" aria-label={pending.label} type={pending.kind === "secret" ? "password" : "text"}
                autoComplete="off" required maxLength={4096} value={value} onChange={event => setDraft({ id: pending.id, text: event.target.value })} disabled={sending} />
            </label>
            <p className="text-caption text-muted-foreground">
              {pending.website ? `Puffle needs this to sign in to ${pending.website}. ` : ""}
              It goes privately to that website. Puffle never sees what you type.
            </p>
            {error?.id === pending.id && <p role="alert" className="text-destructive">{error.message}</p>}
            <div className="flex justify-end">
              <Button size="sm" type="submit" disabled={sending || !value.trim()}>Send privately</Button>
            </div>
          </form>
        ) : (
          <p role="status" className="text-muted-foreground">
            {sent?.resumed === false ? "Sent privately. Tell Puffle to continue." : "Sent privately. Puffle is continuing."}
          </p>
        )}
      </section>
    </div>
  );
}
