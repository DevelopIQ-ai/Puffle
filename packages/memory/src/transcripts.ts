import type { MemoryFiles } from "./files";
import { localDateStamp, transcriptPath } from "./paths";
import { redactSensitiveText, scanMemoryText } from "./safety";

/**
 * The searchable archive of what was actually said.
 *
 * eve already keeps every session's raw event stream, durably and verbatim, but
 * that stream is a replay log: it answers "what happened in session X" and
 * cannot answer "when did we decide the pricing". So each turn is also
 * projected into a per-session markdown document under `transcripts/`, which
 * the indexer picks up like any other document and a memory search can then
 * reach. The projection is derived state: dropping the whole directory costs
 * search recall, never the record itself.
 *
 * Transcripts are never injected into a turn. They are quoted words, often
 * somebody else's, so they are reachable only when the agent goes looking.
 */

export interface TranscriptTurn {
  turnId: string;
  lines: { role: "user" | "assistant"; text: string }[];
}

/** A turn already written is skipped, so replaying a session cannot double it. */
export function transcriptTurnMarker(turnId: string): string {
  return `<!-- turn ${turnId.replace(/[^A-Za-z0-9._:-]/g, "-")} -->`;
}

async function renderTurn(turn: TranscriptTurn, now: Date): Promise<string | null> {
  const time = now.toISOString().slice(11, 16);
  const blocks: string[] = [];
  for (const line of turn.lines) {
    const text = redactSensitiveText(line.text.trim(), true).trim();
    if (!text) continue;
    // A transcript carries text written by other people, and search results are
    // read by the model, so a turn carrying an injection payload is recorded as
    // having happened without reproducing what it said.
    const verdict = await scanMemoryText(text);
    const body = verdict.ok ? text : `[withheld: ${verdict.reason}]`;
    blocks.push(`**${line.role}** ${time}\n\n${body}`);
  }
  if (blocks.length === 0) return null;
  return `${transcriptTurnMarker(turn.turnId)}\n\n${blocks.join("\n\n")}`;
}

/** Reads one stable turn block back out of a transcript projection. */
export function extractTranscriptTurn(content: string, turnId: string): string | null {
  const marker = transcriptTurnMarker(turnId);
  const start = content.indexOf(marker);
  if (start === -1) return null;
  const bodyStart = start + marker.length;
  const next = content.indexOf("<!-- turn ", bodyStart);
  const body = content.slice(bodyStart, next === -1 ? undefined : next).trim();
  return body.length === 0 ? null : body;
}

/**
 * Appends one turn to its session's transcript document, incrementally: only
 * the new turn is written, and a turn whose marker is already present is a
 * no-op. Returns the document path, or null when the turn had nothing to record.
 */
export async function appendTranscriptTurn(
  files: MemoryFiles,
  sessionId: string,
  turn: TranscriptTurn,
  options: { now?: Date } = {}
): Promise<string | null> {
  const now = options.now ?? new Date();
  const block = await renderTurn(turn, now);
  if (block === null) return null;

  const path = transcriptPath(localDateStamp(now), sessionId);
  const existing = await files.read(path);
  if (existing?.includes(transcriptTurnMarker(turn.turnId))) return path;

  const heading = `---\ntitle: transcript ${sessionId}\ndate: ${localDateStamp(now)}\nsession: ${sessionId}\n---\n\n# transcript ${sessionId}\n\n${block}\n`;
  return files.append(path, `\n${block}\n`, heading);
}
