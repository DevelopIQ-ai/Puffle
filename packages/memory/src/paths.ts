/**
 * Memory paths are logical keys inside one org's namespace, not filesystem
 * paths: `org/index.md`, `users/<id>/reporting.md`, `transcripts/<day>-<session>.md`.
 * The bytes live in postgres rows.
 */
export const TRANSCRIPT_DIR = "transcripts";
export const QUARANTINE_DIR = "quarantine";

export const transcriptPathPattern = /^transcripts\/(\d{4}-\d{2}-\d{2})-([A-Za-z0-9._-]+)\.md$/;

/**
 * One transcript document per session per day. The day is in the key so a
 * conversation that runs past midnight, or resumes the next morning, files
 * itself under the day it was spoken rather than growing one unbounded document.
 */
export function transcriptPath(dateStamp: string, sessionId: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStamp)) throw new Error(`invalid date stamp: ${dateStamp}`);
  const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
  if (!safe || /^[-.]+$/.test(safe)) throw new Error(`invalid session id: ${sessionId}`);
  return `${TRANSCRIPT_DIR}/${dateStamp}-${safe}.md`;
}

export function isTranscriptPath(path: string): boolean {
  return transcriptPathPattern.test(path);
}

export function transcriptDate(path: string): string | null {
  return transcriptPathPattern.exec(path)?.[1] ?? null;
}

export function localDateStamp(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** Refuse anything that could escape the org's namespace or address another org. */
export function assertMemoryPath(relPath: string): string {
  if (!relPath || relPath.length > 200) throw new Error(`invalid memory path: ${relPath}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(relPath) || relPath.includes("..") || relPath.includes("//")) {
    throw new Error(`invalid memory path: ${relPath}`);
  }
  return relPath;
}
