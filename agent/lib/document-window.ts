import { runInNewContext } from "node:vm";

/** A bounded read of a long document: passages around a phrase, or the
 * section starting at a character offset from a previous read. */
export interface DocumentWindowRequest {
  readonly find?: string;
  readonly offset?: number;
}

export interface DocumentPassage {
  readonly start: number;
  readonly text: string;
}

export interface DocumentWindow {
  readonly totalLength: number;
  readonly find: string | null;
  readonly passages: readonly DocumentPassage[];
  readonly nextOffset: number | null;
}

/**
 * Fixed windowing code. The same source runs inside the disposable rendering
 * browser, where the full visible text already exists, and in this process for
 * ordinary fetches, so the two paths cannot drift. It must stay one
 * self-contained ES2020 function: no imports, helpers or outer references.
 */
export const DOCUMENT_WINDOW_SOURCE = String.raw`function (text, request) {
  var LIMIT = 12000, MAX_PASSAGES = 5, BEFORE = 500, AFTER = 1000, SNAP = 200;
  text = String(text || "");
  var total = text.length;
  var offset = Math.max(0, Math.min(Math.floor(Number(request && request.offset) || 0), total));
  var find = request && typeof request.find === "string" ? request.find.trim().slice(0, 80) : "";
  function snapStart(index) {
    if (index <= 0) return 0;
    var line = text.lastIndexOf("\n", index);
    return line >= 0 && index - line <= SNAP ? line + 1 : index;
  }
  function snapEnd(index) {
    if (index >= total) return total;
    var line = text.indexOf("\n", index);
    return line >= 0 && line - index <= SNAP ? line : index;
  }
  if (!find) {
    var end = snapEnd(Math.min(total, offset + LIMIT));
    if (end - offset > LIMIT) end = offset + LIMIT;
    return { totalLength: total, find: null, passages: offset < total ? [{ start: offset, text: text.slice(offset, end) }] : [],
      nextOffset: end < total ? end : null };
  }
  var words = find.split(/\s+/).map(function (word) { return word.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"); });
  var pattern = new RegExp(words.join("\\s+"), "giu");
  pattern.lastIndex = offset;
  var passages = [], used = 0, nextOffset = null, match;
  while ((match = pattern.exec(text)) !== null) {
    if (match[0].length === 0) { pattern.lastIndex += 1; continue; }
    var from = snapStart(Math.max(offset, match.index - BEFORE));
    var to = snapEnd(Math.min(total, match.index + match[0].length + AFTER));
    var last = passages[passages.length - 1];
    if (last && from <= last.end) {
      var grown = Math.min(to, last.end + (LIMIT - used));
      if (grown > last.end) { used += grown - last.end; last.end = grown; }
      if (grown < to) { nextOffset = match.index; break; }
      continue;
    }
    if (passages.length >= MAX_PASSAGES || used + (to - from) > LIMIT) { nextOffset = match.index; break; }
    passages.push({ start: from, end: to });
    used += to - from;
  }
  return { totalLength: total, find: find, nextOffset: nextOffset,
    passages: passages.map(function (passage) { return { start: passage.start, text: text.slice(passage.start, passage.end) }; }) };
}`;

let compiled: ((text: string, request: DocumentWindowRequest) => DocumentWindow) | undefined;

/** Applies the shared windowing code to text already read in this process. */
export function documentWindow(text: string, request: DocumentWindowRequest): DocumentWindow {
  compiled ??= runInNewContext(`(${DOCUMENT_WINDOW_SOURCE})`) as typeof compiled;
  // Results cross a context boundary; copy them into this realm's objects.
  return JSON.parse(JSON.stringify(compiled!(text, request))) as DocumentWindow;
}

/** Model-facing text for a window. Markers sit between passages, never inside
 * them, and route evidence is matched against one passage at a time. */
export function describeDocumentWindow(window: DocumentWindow): string {
  const { passages, totalLength, find, nextOffset } = window;
  if (find === null) {
    const passage = passages[0];
    if (passage === undefined) return `[No text at this offset. The document has ${totalLength} characters.]`;
    const end = passage.start + passage.text.length;
    return `[Section from character ${passage.start} to ${end} of ${totalLength}]\n${passage.text}`
      + (nextOffset === null ? "\n[End of document]" : `\n[More text follows: read again with offset ${nextOffset}]`);
  }
  if (passages.length === 0) {
    return `[No matches for "${find}" in ${totalLength} characters. Try a different phrase such as "API key", "Authorization" or "Bearer".]`;
  }
  return [
    `[Passages matching "${find}" in a document of ${totalLength} characters]`,
    ...passages.map((passage, index) => `[Passage ${index + 1}, from character ${passage.start}]\n${passage.text}\n[End of passage ${index + 1}]`),
    nextOffset === null ? "[No further matches]" : `[More matches follow: read again with the same find and offset ${nextOffset}]`
  ].join("\n\n");
}
