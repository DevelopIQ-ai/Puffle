import { useEffect, useMemo, useState } from "react";
import type { ChatOrigin } from "./console-api";
import type { ChatSenderIds } from "./channel-message";
import { invalidateQueries, queryCacheScope } from "./query-cache";

interface SendersAnswer {
  readonly senders: Record<string, string>;
  /** Everyone the chat's stored messages show writing, when the server read them all. */
  readonly senderIds?: readonly string[];
}

/** One request per chat and set of unnamed senders, shared by every remount. */
const lookups = new Map<string, Promise<SendersAnswer>>();

function fetchSenders(sessionId: string, wanted: string, onRecorded: (() => void) | undefined): Promise<SendersAnswer> {
  const key = `${queryCacheScope() ?? ""}\n${sessionId}\n${wanted}`;
  let lookup = lookups.get(key);
  if (lookup === undefined) {
    lookup = fetch(`/api/chats/${encodeURIComponent(sessionId)}/senders`, { method: "POST" })
      .then(async (response): Promise<SendersAnswer> => {
        const payload = await response.json().catch(() => null) as {
          ok?: boolean; senders?: unknown; recorded?: unknown; senderIds?: unknown; complete?: unknown;
        } | null;
        if (!response.ok || payload?.ok !== true || payload.senders === null || typeof payload.senders !== "object") return { senders: {} };
        // The server saved the names on the chat, so the sidebar's copy of it is stale.
        if (payload.recorded === true) {
          invalidateQueries("chats");
          onRecorded?.();
        }
        const senders = Object.fromEntries(Object.entries(payload.senders)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].trim().length > 0));
        const senderIds = payload.complete === true && Array.isArray(payload.senderIds)
          ? payload.senderIds.filter((id): id is string => typeof id === "string")
          : undefined;
        return senderIds === undefined ? { senders } : { senders, senderIds };
      })
      .catch(() => ({ senders: {} }));
    // A lookup that settled nothing is retried on the next open, not for every render.
    void lookup.then((answer) => { if (answer.senderIds === undefined) lookups.delete(key); });
    lookups.set(key, lookup);
  }
  return lookup;
}

/**
 * Names the Slack senders of a chat that its index has not recorded. A chat
 * stored before the runtime kept a name per sender carries one author, so the
 * server names its other writers once from their stored messages and records
 * them on the chat. The loaded history may be a recent slice, so the server's
 * list of everyone who wrote is what decides whether the stored author can
 * stand in for an unnamed sender.
 */
export function useChatSenders(
  sessionId: string | undefined,
  origin: ChatOrigin | undefined,
  loaded: { readonly ids: ReadonlySet<string> },
  onRecorded?: () => void
): { readonly origin: ChatOrigin | undefined; readonly senders: ChatSenderIds } {
  const known = origin?.senders;
  const missing = useMemo(
    () => [...loaded.ids].filter((id) => known?.[id] === undefined).sort(),
    [loaded.ids, known]
  );
  const wanted = origin?.channel === "slack" && sessionId !== undefined && missing.length > 0 ? missing.join(",") : null;
  const [found, setFound] = useState<{ readonly key: string; readonly answer: SendersAnswer } | null>(null);
  useEffect(() => {
    if (wanted === null || sessionId === undefined) return;
    let current = true;
    const key = `${sessionId}\n${wanted}`;
    void fetchSenders(sessionId, wanted, onRecorded).then((answer) => {
      if (current) setFound({ key, answer });
    });
    return () => { current = false; };
  }, [sessionId, wanted, onRecorded]);
  return useMemo(() => {
    const answer = found !== null && found.key === `${sessionId}\n${wanted}` ? found.answer : undefined;
    const ids = new Set([...loaded.ids, ...(answer?.senderIds ?? [])]);
    const senders = { ids, complete: answer?.senderIds !== undefined };
    if (origin === undefined || answer === undefined || Object.keys(answer.senders).length === 0) return { origin, senders };
    return { origin: { ...origin, senders: { ...answer.senders, ...origin.senders } }, senders };
  }, [origin, found, sessionId, wanted, loaded.ids]);
}
