export interface WorkspaceSeedAdvance {
  readonly key: string;
  readonly remount: boolean;
}

/**
 * The cursor the mounted execution store was seeded with. A rolled-over chat
 * seeds no session at all, and its cursor restarts at zero, which is also where
 * a store mounted on the retired session's empty cursor sits. Keyed by index
 * alone the two match, the store keeps the retired session, and the chat goes
 * on reading that session's unanswered cards as its own.
 */
export function advanceWorkspaceSeed(
  current: string,
  sessionId: string,
  seeded: { readonly sessionId?: string; readonly streamIndex: number }
): WorkspaceSeedAdvance {
  const key = seeded.sessionId === undefined ? `${sessionId}:continued` : `${sessionId}:${seeded.streamIndex}`;
  return { key, remount: current !== key };
}
