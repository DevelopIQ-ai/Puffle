"use client";

/**
 * What the question a chat is waiting on is about, asked of Puffle's own server.
 *
 * The card in the transcript knows only that a tool wants approval, because that
 * is all eve can say by itself. The service, the account and the act come from
 * the org's own record of the parked call, so nothing about a customer's
 * connections has to travel through the model or the message to be shown.
 */
import { useEffect, useRef, useState } from "react";
import { pendingApproval, type ApprovalIntent } from "./console-api";

/**
 * How long the card keeps asking, and how often.
 *
 * The question and the record of it are written by two different processes, and
 * the card can be painted from an event that arrived first, so a single miss is
 * ordinary rather than an answer. For an agent's unattended run the record can
 * land many seconds after the question. The card asks quickly at first, then
 * keeps asking slowly for as long as it is open, because a card that never
 * learns what it asks about cannot be answered the way the run needs.
 */
const ASK_EVERY_MS = 1_200;
const ASK_FOR_MS = 3_000;
const ASK_SLOWLY_EVERY_MS = 5_000;
/** An approval card is answerable for 15 minutes plus a short grace. */
const ASK_SLOWLY_FOR_MS = 20 * 60_000;

/**
 * When to ask next, or null to stop: fast inside the first window, then slowly
 * while the card can still be answered, and never for a card no longer live.
 */
export function nextPendingApprovalAsk(startedAt: number, now: number, live: boolean): number | null {
  const elapsed = now - startedAt;
  if (elapsed < ASK_FOR_MS) return ASK_EVERY_MS;
  return live && elapsed < ASK_SLOWLY_FOR_MS ? ASK_SLOWLY_EVERY_MS : null;
}

export function usePendingApproval(sessionId: string | undefined, callId: string | undefined, live = false): ApprovalIntent | null | undefined {
  const [intent, setIntent] = useState<ApprovalIntent | null | undefined>(undefined);
  // Read when deciding whether to ask again, so answering a card stops the
  // slow asking without starting a new lookup.
  const liveRef = useRef(live);
  liveRef.current = live;

  useEffect(() => {
    if (sessionId === undefined || callId === undefined) {
      setIntent(null);
      return;
    }
    setIntent(undefined);
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    const again = () => {
      // After the short window the card shows its plain wording, and keeps
      // asking so it can still learn what it asks about.
      if (Date.now() - startedAt >= ASK_FOR_MS) setIntent((current) => current ?? null);
      const wait = nextPendingApprovalAsk(startedAt, Date.now(), liveRef.current);
      if (wait !== null) timer = setTimeout(ask, wait);
    };
    const ask = () => {
      void pendingApproval(sessionId, callId)
        .then((found) => {
          if (!live) return;
          if (found !== null) {
            setIntent(found);
            return;
          }
          again();
        })
        .catch(() => {
          if (live) again();
        });
    };
    ask();
    return () => {
      live = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [callId, sessionId]);

  return intent;
}
