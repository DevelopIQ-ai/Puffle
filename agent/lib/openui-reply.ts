/* Splits a reply into markdown and openui-lang interface blocks. */

type OpenUiReplySegment =
  | { readonly kind: "markdown"; readonly text: string }
  /** `complete` is false until the closing fence arrives. */
  | { readonly kind: "openui"; readonly source: string; readonly complete: boolean };

const OPENUI_FENCE_OPEN = /^ {0,3}(`{3,})[ \t]*openui(?:-lang)?[ \t]*$/u;
/** A backtick fence's info string cannot contain a backtick, as in CommonMark. */
const ANY_FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/u;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;
const PARTIAL_OPENUI_FENCE = /^ {0,3}`{3,}[ \t]*(o[a-z-]*)$/u;

function hasOpenUiBlock(text: string): boolean {
  return text.split(/\r?\n/u).some((line) => OPENUI_FENCE_OPEN.test(line));
}

/** A closing fence uses the opening fence's character and is at least as long. */
function closesFence(line: string, fence: string): boolean {
  const close = FENCE_CLOSE.exec(line)?.[1];
  return close !== undefined && close[0] === fence[0] && close.length >= fence.length;
}

/** Markdown and interface blocks in order; a half-written last fence is held back. */
export function splitOpenUiReply(text: string): OpenUiReplySegment[] {
  if (!hasOpenUiBlock(text) && !PARTIAL_OPENUI_FENCE.test(text.slice(text.lastIndexOf("\n") + 1))) return [{ kind: "markdown", text }];
  const segments: OpenUiReplySegment[] = [];
  const lines = text.split(/\r?\n/u);
  let markdown: string[] = [];
  let block: string[] | null = null;
  /** The opening fence of the interface or other code block the line is in. */
  let fence: string | null = null;
  const flushMarkdown = () => {
    if (markdown.join("").trim().length > 0) segments.push({ kind: "markdown", text: markdown.join("\n") });
    markdown = [];
  };
  lines.forEach((line, index) => {
    if (fence !== null && closesFence(line, fence)) {
      if (block === null) markdown.push(line);
      else segments.push({ kind: "openui", source: block.join("\n"), complete: true });
      block = null;
      fence = null;
      return;
    }
    if (fence !== null) {
      (block ?? markdown).push(line);
      return;
    }
    const openui = OPENUI_FENCE_OPEN.exec(line);
    if (openui !== null) {
      flushMarkdown();
      block = [];
      fence = openui[1];
      return;
    }
    const partial = PARTIAL_OPENUI_FENCE.exec(line)?.[1];
    if (index === lines.length - 1 && partial !== undefined && "openui-lang".startsWith(partial)) return;
    fence = ANY_FENCE_OPEN.exec(line)?.[1] ?? null;
    markdown.push(line);
  });
  if (block !== null) segments.push({ kind: "openui", source: (block as string[]).join("\n"), complete: false });
  flushMarkdown();
  return segments;
}

/** The reply without interface blocks, for channels that cannot draw them. */
export function withoutOpenUiBlocks(text: string): string {
  if (!hasOpenUiBlock(text)) return text;
  const markdown = splitOpenUiReply(text)
    .flatMap((segment) => segment.kind === "markdown" ? [segment.text.trim()] : [])
    .join("\n\n");
  return markdown.length > 0 ? markdown : "I formatted this answer for the Puffle console. Open this chat there to see it.";
}
