/**
 * Which running sessions the console started, for the few places that treat a
 * console chat differently from slack, email or scheduled work.
 */
const MAX_TRACKED_SESSIONS = 512;

/** Sessions the console started, which is where a chat row is expected. */
const consoleSessions = new Set<string>();

/**
 * Notes that this session is a console chat.
 */
export function rememberConsoleChat(sessionId: string): void {
  if (consoleSessions.has(sessionId)) return;
  consoleSessions.add(sessionId);
  while (consoleSessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = consoleSessions.values().next();
    if (oldest.done) break;
    consoleSessions.delete(oldest.value);
  }
}

/** Exposed for tests, which must not leak sessions into each other. */
export function forgetConsoleChat(sessionId: string): void {
  consoleSessions.delete(sessionId);
}

/** Whether a chat row is expected for this session at all. */
export function isConsoleChat(sessionId: string): boolean {
  return consoleSessions.has(sessionId);
}
