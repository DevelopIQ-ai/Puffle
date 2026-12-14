/**
 * Stored turns as both history routes answer them, for fetch stubs that stand
 * in for saved history: the chat log the console reads by default, and the
 * messages route a deployment keeps with the log switched off.
 */
export function storedTurnsResponse(
  requested: string,
  turns: ReadonlyArray<{ readonly turnSequence: number; readonly payload: { readonly artifacts: readonly unknown[] } }>
): Response | undefined {
  const path = new URL(requested, "http://console.test").pathname;
  const match = /^\/api\/chats\/([^/]+)\/(messages|log|log\/entries)$/.exec(path);
  if (match === null) return undefined;
  if (match[2] === "messages") return Response.json({ turns, hasMore: false });
  const sessionId = decodeURIComponent(match[1]!);
  const entries = turns.map(turn => ({
    entryKey: `${sessionId}/turn_${turn.turnSequence}`, kind: "turn", sourceSessionId: sessionId,
    turnId: `turn_${turn.turnSequence}`, turnSequence: turn.turnSequence, state: "completed", payload: turn.payload
  }));
  if (match[2] === "log/entries") return Response.json({ ok: true, entries });
  return Response.json({ ok: true, chatKey: sessionId, headSeq: entries.length,
    skeleton: entries.map(({ payload: _payload, ...position }) => position), entries });
}
