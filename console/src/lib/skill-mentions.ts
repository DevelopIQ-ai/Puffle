/**
 * The composer's `/` menu: a slash typed where a word can start opens the org's
 * skills, and picking one writes its slug into the draft. Puffle's skills are
 * offered to the model by name, so `/quote_followup` in a message is the member
 * naming the skill they want rather than a client-side command.
 */

/** A slash the caret is still inside, and whatever has been typed after it. */
export interface SkillMention {
  /** Index of the `/` itself. */
  start: number;
  /** The characters between the `/` and the caret. */
  query: string;
}

/** What a skill slug may contain, and therefore what a query may narrow on. */
const QUERY = /^[a-zA-Z0-9_-]*$/;
const COMMAND_QUERY = /^[a-zA-Z0-9_ -]*$/;

/**
 * The mention the caret sits in, or null when the caret is not after a slash
 * that starts a word. A slash mid-word (a url, a date, a path) is not a menu.
 */
export function skillMentionAt(text: string, caret: number): SkillMention | null {
  return slashMentionAt(text, caret, QUERY);
}

/**
 * A command phrase uses the same word-boundary and URL/path suppression as a
 * skill mention, but accepts spaces so `/goal pause` remains open while typed.
 */
export function slashCommandAt(text: string, caret: number): SkillMention | null {
  return slashMentionAt(text, caret, COMMAND_QUERY);
}

function slashMentionAt(text: string, caret: number, queryPattern: RegExp): SkillMention | null {
  const upToCaret = text.slice(0, caret);
  const start = upToCaret.lastIndexOf("/");
  if (start === -1) return null;
  const before = start === 0 ? "" : text[start - 1];
  if (before !== "" && !/\s/.test(before)) return null;
  const query = upToCaret.slice(start + 1);
  if (!queryPattern.test(query)) return null;
  return { start, query };
}

/** Removes the complete command phrase while retaining the surrounding draft. */
export function removeSlashCommand(text: string, mention: SkillMention): { text: string; caret: number } {
  const head = text.slice(0, mention.start);
  const rest = text.slice(mention.start + 1 + mention.query.length);
  const withoutCommand = `${head}${rest}`;
  const textWithoutDoubleSpace = withoutCommand.replace(/^\s+/, "");
  return { text: textWithoutDoubleSpace, caret: Math.min(head.length, textWithoutDoubleSpace.length) };
}

export interface MentionableSkill {
  slug: string;
  description: string;
  enabled: boolean;
  /** The body, carried so callers can hand their skill rows straight through. */
  markdown: string;
  /** Absent on a skill the console has not tombstoned. */
  deleted?: boolean;
}

/**
 * The skills a mention offers: every enabled one stays loadable by name (the
 * runtime charges only the bodies it pulls in per session), narrowed by the
 * query, with slug matches ahead of description matches so typing the name of
 * a skill puts that skill first.
 */
export function matchSkills<T extends MentionableSkill>(skills: readonly T[], query: string): T[] {
  const available = skills.filter((skill) => skill.enabled && !skill.deleted);
  const needle = query.toLowerCase();
  if (needle.length === 0) return [...available];
  const ranked: { rank: number; skill: T }[] = [];
  for (const skill of available) {
    const slug = skill.slug.toLowerCase();
    const rank = slug.startsWith(needle) ? 0 : slug.includes(needle) ? 1 : 2;
    if (rank === 2 && !skill.description.toLowerCase().includes(needle)) continue;
    ranked.push({ rank, skill });
  }
  return ranked.sort((left, right) => left.rank - right.rank).map((entry) => entry.skill);
}

/**
 * The draft with the mention completed. A trailing space follows the slug so
 * the request the member is about to type does not run into the skill's name.
 */
export function applySkillMention(
  text: string,
  mention: SkillMention,
  slug: string
): { text: string; caret: number } {
  const head = `${text.slice(0, mention.start)}/${slug} `;
  const rest = text.slice(mention.start + 1 + mention.query.length);
  return { text: `${head}${rest.startsWith(" ") ? rest.slice(1) : rest}`, caret: head.length };
}
