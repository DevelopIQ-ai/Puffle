import { isValidSkillSlug } from "../../../agent/lib/org-skill-file.ts";

/** What a SKILL.md file gives us before anyone edits it in the dialog. */
export interface ImportedSkill {
  slug: string;
  description: string;
  markdown: string;
}

/** The extensions the file picker and the drop handler both accept. */
export const SKILL_FILE_ACCEPT = ".md,.txt,text/markdown,text/plain";

export function isSkillFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".txt");
}

/**
 * Turns a name a person or another agent wrote into a slug this org can save.
 * Anything that is not a slug character becomes a dash, so "Weekly Status
 * Report" imports as "weekly-status-report" rather than being refused.
 */
export function skillSlugFrom(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/\.(md|txt)$/, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "")
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/, "");
  return isValidSkillSlug(slug) ? slug : "";
}

/** A block scalar header: "|" or ">", with optional chomping and indent digits. */
const BLOCK_SCALAR = /^([|>])[+-]?\d*$/;

/**
 * Joins the lines of a wrapped scalar the way YAML folds one: a line break
 * inside a paragraph becomes a space, and a blank line stays a break.
 */
function fold(lines: string[]): string {
  const paragraphs: string[] = [];
  let current = "";
  for (const line of lines) {
    if (line.length === 0) {
      if (current.length > 0) paragraphs.push(current);
      current = "";
      continue;
    }
    current = current.length === 0 ? line : `${current} ${line}`;
  }
  if (current.length > 0) paragraphs.push(current);
  return paragraphs.join("\n");
}

/**
 * Where an open quoted scalar closes, searching from `from`, or -1 when it
 * stays open past the end of the line and carries on to the next one.
 */
function closingQuote(raw: string, quote: string, from: number): number {
  for (let index = from; index < raw.length; index += 1) {
    if (quote === '"' && raw[index] === "\\") {
      index += 1;
      continue;
    }
    if (raw[index] !== quote) continue;
    // "''" inside a single-quoted scalar is an escaped quote, not the end.
    if (quote === "'" && raw[index + 1] === "'") {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/**
 * Where a comment starts in a plain scalar, or -1. A "#" only opens one at the
 * start of a line or after a space, so "a#b" and "#tags" mid-line are content.
 */
function plainComment(raw: string): number {
  return raw.search(/(?:^|\s)#/);
}

/** Takes the quotes off a scalar. Puffle writes JSON, other agents do not. */
function unquote(raw: string): string {
  if (raw.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "string") return parsed;
    } catch {
      // A description that is not valid JSON is still worth keeping verbatim.
    }
    return raw.replace(/^"|"$/g, "");
  }
  if (raw.startsWith("'")) return raw.replace(/^'|'$/g, "").replace(/''/g, "'");
  return raw;
}

/**
 * Reads one scalar out of a YAML frontmatter block. Puffle writes its own
 * descriptions as JSON strings (see serializeSkillFile), and other agents write
 * them bare, in single quotes, or as a block scalar carried on the indented
 * lines under the key, which is what most SKILL.md files in the wild look like.
 * Reading only the key's own line would import a description of ">-".
 */
function frontmatterValue(frontmatter: string, key: string): string | undefined {
  const lines = frontmatter.split(/\r?\n/);
  const at = lines.findIndex((line) => new RegExp(`^${key}:(?:[ \t]|$)`).test(line));
  if (at === -1) return undefined;

  const written = lines[at].slice(key.length + 1).trim();
  const block = BLOCK_SCALAR.exec(written);

  // How the value opens decides how every line under it reads. A quote that
  // closes on this line ends the value; one that stays open makes the lines
  // below it literal content; a plain scalar wraps until a comment stops it.
  let head = written;
  let open: string | undefined;
  let finished = false;
  if (block === null) {
    const opener = written[0];
    if (opener === '"' || opener === "'") {
      const close = closingQuote(written, opener, 1);
      if (close === -1) open = opener;
      else {
        head = written.slice(0, close + 1);
        finished = true;
      }
    } else {
      const comment = plainComment(written);
      if (comment !== -1) {
        head = written.slice(0, comment).trimEnd();
        finished = true;
      }
    }
  }

  // A key sits at column 0, so the indented lines under it carry its value on.
  const continued: string[] = [];
  for (let index = at + 1; index < lines.length && !finished; index += 1) {
    const line = lines[index];
    if (line.trim().length === 0) {
      continued.push("");
      continue;
    }
    if (!/^[ \t]/.test(line)) break;
    // A block keeps its indentation until the whole block's own indent is known.
    if (block !== null) {
      continued.push(line);
      continue;
    }
    const text = line.trim();
    if (open !== undefined) {
      // Still inside the quotes: every character is content, "#" included,
      // and the value ends where the quote finally closes.
      const close = closingQuote(text, open, 0);
      continued.push(close === -1 ? text : text.slice(0, close + 1));
      if (close !== -1) break;
      continue;
    }
    // Wrapping a plain scalar: a quote here is an ordinary character, and only
    // a comment ends the value, whether it opens the line or follows the text.
    const comment = plainComment(text);
    if (comment === 0) break;
    if (comment === -1) {
      continued.push(text);
      continue;
    }
    continued.push(text.slice(0, comment).trimEnd());
    break;
  }
  while (continued.length > 0 && continued[continued.length - 1].length === 0) continued.pop();

  if (block !== null) {
    // The block is indented as a whole, and what is left is the author's own
    // structure: a nested list under "description: |" keeps its shape.
    const indents = continued.filter((line) => line.length > 0).map((line) => line.length - line.trimStart().length);
    const outer = indents.length === 0 ? 0 : Math.min(...indents);
    for (let index = 0; index < continued.length; index += 1) continued[index] = continued[index].slice(outer);
  }

  const value =
    block === null
      ? unquote(fold(head.length === 0 ? continued : [head, ...continued]))
      : block[1] === "|"
        ? continued.join("\n").trimEnd()
        : fold(continued.map((line) => line.trim()));

  return value.length === 0 ? undefined : value;
}

/** A YAML frontmatter block at the very start of a file, its fields captured. */
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/**
 * Splits an uploaded SKILL.md into the three fields the editor holds. A file
 * with no frontmatter is all body: the name comes from the filename and the
 * description is left for the person to write, because a skill Puffle cannot
 * tell apart from another one is worse than an empty field in a form.
 */
export function parseSkillFile(fileName: string, text: string): ImportedSkill {
  const body = text.replace(/^\uFEFF/, "");
  const fenced = FRONTMATTER.exec(body);
  const frontmatter = fenced === null ? "" : fenced[1];
  const markdown = (fenced === null ? body : body.slice(fenced[0].length)).replace(/^\s+/, "").trimEnd();

  // "SKILL.md" is the convention, so the folder holds the name, not the file.
  const stem = /^skill\.(md|txt)$/i.test(fileName) ? "" : fileName;
  const named = frontmatterValue(frontmatter, "name");
  const slug = skillSlugFrom(named ?? stem);

  return {
    slug,
    description: frontmatterValue(frontmatter, "description") ?? "",
    markdown
  };
}

/**
 * The readable part of a skill file: every leading frontmatter block dropped.
 * A generated file can carry two, Puffle's own above the one the imported
 * skill brought, and a renderer would show the second as a heading.
 */
export function skillFileBody(text: string): string {
  let body = text.replace(/^\uFEFF/, "").replace(/^\s+/, "");
  for (let fenced = FRONTMATTER.exec(body); fenced !== null && isYamlFields(fenced[1]); fenced = FRONTMATTER.exec(body)) {
    body = body.slice(fenced[0].length).replace(/^\s+/, "");
  }
  return body.trimEnd();
}

/**
 * Whether a `---` fenced block is frontmatter rather than Markdown between two
 * horizontal rules: every line is a `key: value` field, a list item, an
 * indented continuation or a comment, and at least one is a field.
 */
function isYamlFields(block: string): boolean {
  const lines = block.split(/\r?\n/).filter(line => line.trim() !== "");
  return lines.some(line => /^[\w.-]+\s*:/.test(line))
    && lines.every(line => /^(?:[\w.-]+\s*:|\s|-\s|#)/.test(line));
}
