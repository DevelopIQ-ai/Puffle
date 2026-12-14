/**
 * remark-math only understands dollar delimiters, but models routinely emit
 * LaTeX's own `\[ ... \]` and `\( ... \)`, which then reach the page as literal
 * backslashes and braces. Rewriting them to dollar math (always doubled, so
 * single dollars stay currency) is what makes those formulas render: `\[ ... \]`
 * becomes a `$$` block on its own lines, and `\( ... \)` becomes `$$ ... $$`
 * inline, on one line, because text math does not survive a line ending.
 *
 * Code stays untouched: a fenced block or an inline span showing the delimiters
 * is showing them on purpose.
 */
export function normalizeMathDelimiters(markdown: string): string {
  let out = "";
  let index = 0;

  while (index < markdown.length) {
    const fence = matchFence(markdown, index);
    if (fence !== null) {
      out += markdown.slice(index, fence.end);
      index = fence.end;
      continue;
    }

    const span = matchInlineCode(markdown, index);
    if (span !== null) {
      out += markdown.slice(index, span.end);
      index = span.end;
      continue;
    }

    const math = matchMath(markdown, index);
    if (math !== null) {
      if (math.display) {
        out = out.replace(/[ \t]+$/, "");
        // a math block only ends the paragraph above it with a blank line
        // between them, and the same below it.
        if (out.length > 0) out += out.endsWith("\n\n") ? "" : out.endsWith("\n") ? "\n" : "\n\n";
        out += `$$\n${math.body}\n$$`;
        const rest = markdown.slice(math.end);
        if (rest.length > 0 && !rest.startsWith("\n\n")) out += rest.startsWith("\n") ? "\n" : "\n\n";
      } else {
        out += `$$${math.body.replace(/\s+/g, " ")}$$`;
      }
      index = math.end;
      continue;
    }

    out += markdown[index];
    index += 1;
  }

  return out;
}

interface Region {
  end: number;
}

function matchFence(markdown: string, index: number): Region | null {
  if (index > 0 && markdown[index - 1] !== "\n") return null;

  // three spaces of indent at most, the same as the markdown parser: a fourth
  // makes it an indented code block instead, and a fence the parser does not see
  // would have us skip to the wrong place.
  const opening = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(markdown.slice(index));
  if (opening === null) return null;

  const marker = opening[1];
  // a backtick fence cannot carry a backtick in its info string; that line is a
  // paragraph to the markdown parser, and formulas below it are ordinary text.
  if (marker[0] === "`" && opening[2].includes("`")) return null;

  const body = index + opening[0].length - opening[2].length;
  const closing = new RegExp(`\\n {0,3}${marker[0]}{${marker.length},}[ \\t]*(\\n|$)`).exec(
    markdown.slice(body)
  );
  if (closing === null) return { end: markdown.length };

  return { end: body + closing.index + closing[0].length };
}

function matchInlineCode(markdown: string, index: number): Region | null {
  if (markdown[index] !== "`") return null;

  let ticks = 0;
  while (markdown[index + ticks] === "`") ticks += 1;
  const marker = "`".repeat(ticks);
  const closing = markdown.indexOf(marker, index + ticks);
  if (closing === -1) return null;

  return { end: closing + ticks };
}

interface Math {
  body: string;
  display: boolean;
  end: number;
}

function matchMath(markdown: string, index: number): Math | null {
  if (markdown[index] !== "\\") return null;

  const open = markdown[index + 1];
  const close = open === "[" ? "\\]" : open === "(" ? "\\)" : null;
  if (close === null) return null;

  const closing = markdown.indexOf(close, index + 2);
  if (closing === -1) return null;

  const body = markdown.slice(index + 2, closing).trim();
  if (body.length === 0 || body.includes("$")) return null;

  return { body, display: open === "[", end: closing + 2 };
}
