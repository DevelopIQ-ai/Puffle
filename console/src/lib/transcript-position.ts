// Versioned so positions captured during older restoration bugs do not pull
// already-visited chats back to the first turn after a fix ships.
const STORAGE_PREFIX = "puffle:transcript-position:v4:";

export interface TranscriptPosition {
  position: number;
  isAtBottom: boolean;
  anchor?: TranscriptAnchor;
}

export interface TranscriptAnchor {
  messageKey: string;
  offset: number;
}

export function readTranscriptPosition(sessionId: string): TranscriptPosition | null {
  try {
    const value = window.sessionStorage.getItem(`${STORAGE_PREFIX}${sessionId}`);
    if (value !== null) {
      const parsed = JSON.parse(value);
      if (isValidPosition(parsed)) return {
        position: parsed.position,
        isAtBottom: parsed.isAtBottom,
        ...(isValidAnchor(parsed.anchor) ? { anchor: parsed.anchor } : {})
      };
    }
  } catch {
    // Scroll restoration is a convenience, so unavailable or malformed storage
    // is harmless.
  }
  return null;
}

export function writeTranscriptPosition(
  sessionId: string,
  position: number,
  isAtBottom: boolean,
  anchor?: TranscriptAnchor
): void {
  if (!Number.isFinite(position) || position < 0) return;
  try {
    window.sessionStorage.setItem(
      `${STORAGE_PREFIX}${sessionId}`,
      JSON.stringify({ position, isAtBottom, ...(isValidAnchor(anchor) ? { anchor } : {}) })
    );
  } catch {
    // Scroll restoration is a convenience, so unavailable storage is harmless.
  }
}

function isValidAnchor(value: unknown): value is TranscriptAnchor {
  if (typeof value !== "object" || value === null) return false;
  const { messageKey, offset } = value as Record<string, unknown>;
  return typeof messageKey === "string" && messageKey.length > 0
    && typeof offset === "number" && Number.isFinite(offset);
}

export function boundedTranscriptPosition(
  position: number,
  scrollHeight: number,
  clientHeight: number
): number {
  return Math.min(Math.max(position, 0), Math.max(scrollHeight - clientHeight, 0));
}

function isValidPosition(value: unknown): value is TranscriptPosition {
  if (typeof value !== "object" || value === null) return false;
  const { position, isAtBottom } = value as Record<string, unknown>;
  return (
    typeof position === "number" &&
    Number.isFinite(position) &&
    position >= 0 &&
    typeof isAtBottom === "boolean"
  );
}
