import { parseAutomationTriggerMessage } from "./automation-trigger-message";
import { stripAutomationRunPreamble, AUTOMATION_PLUGIN_ACCESS_INSTRUCTION,
  parseAutomationDefinitionResult } from "../../../agent/lib/automation-message";

export interface AutomationPrompt {
  readonly source: string;
  readonly occurredAt?: string;
  readonly repair: boolean;
  /** A scheduled run that started after later due times had passed too, and stood in for them. */
  readonly late?: true;
}

export function automationOccurrenceAt(occurrence: unknown): string | undefined {
  if (occurrence === null || typeof occurrence !== "object" || !("occurredAt" in occurrence)) return undefined;
  const at = occurrence.occurredAt;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : undefined;
}

export function automationPrompt(text: string): AutomationPrompt | undefined {
  text = stripAutomationRunPreamble(text);
  const match = /^<tenant_action>\n[\s\S]*?\n<\/tenant_action>\n\n(?:<(agent|automation)_memory>\n[\s\S]*?\n<\/\1_memory>\n\n)?([\s\S]*?)<untrusted_trigger_data>\n([\s\S]*?)\n<\/untrusted_trigger_data>(?:\n\n<(agent|automation)_recovery>\n[\s\S]*?\n<\/\4_recovery>)?$/u.exec(text);
  if (match === null) return undefined;
  let note = match[2]!;
  const pluginPrefix = `${AUTOMATION_PLUGIN_ACCESS_INSTRUCTION}\n<required_plugin_access>\n`;
  if (note.startsWith(pluginPrefix)) {
    const suffix = "\n</required_plugin_access>\n\n";
    const end = note.indexOf(suffix, pluginPrefix.length);
    if (end < 0) return undefined;
    try {
      if (!Array.isArray(JSON.parse(note.slice(pluginPrefix.length, end)))) return undefined;
    } catch { return undefined; }
    note = note.slice(end + suffix.length);
  }
  const data = match[3]!;
  const repair = match[4] !== undefined;
  try {
    const occurrence: unknown = JSON.parse(data);
    if (occurrence === null || typeof occurrence !== "object" || !("source" in occurrence)
      || typeof occurrence.source !== "string" || !("event" in occurrence) || typeof occurrence.event !== "string"
      || !("payload" in occurrence)) return undefined;
    // Named invocations and browser recovery compose runtime instructions
    // between sections. Other annotated envelopes remain ordinary messages.
    if (note.length > 0 && occurrence.source !== "agent-mention" && occurrence.source !== "browser-recovery") return undefined;
    const payload = occurrence.payload;
    const late = occurrence.source === "schedule" && payload !== null && typeof payload === "object"
      && (payload as { laterScheduledTimesPassed?: unknown }).laterScheduledTimesPassed === true;
    return { source: occurrence.source, occurredAt: automationOccurrenceAt(occurrence), repair, ...(late ? { late: true as const } : {}) };
  } catch {
    if (note.length > 0 || !data.endsWith("\n[trigger data truncated]")) return undefined;
    const source = /"source":\s*"([^"\\]+)"/u.exec(data)?.[1];
    const occurredAt = /"occurredAt":\s*"([^"\\]+)"/u.exec(data)?.[1];
    return source ? { source, occurredAt: automationOccurrenceAt({ occurredAt }), repair } : undefined;
  }
}

export function automationTriggerPhrase(source: string): string {
  if (source === "schedule") return "schedule";
  if (source === "webhook") return "a webhook";
  if (source === "agent-mention") return "a mention";
  if (source === "browser-recovery") return "browser recovery";
  return source;
}

/**
 * What a run was told, for its work details: the saved instructions and any
 * trigger data, without the runtime's preamble, tags and envelope.
 */
export function automationRunInput(text: string): string {
  const trigger = parseAutomationTriggerMessage(text);
  if (trigger === null) return text;
  const payload = trigger.payload;
  const data = payload === undefined || payload === null || (typeof payload === "object" && Object.keys(payload).length === 0)
    ? undefined : JSON.stringify(payload, null, 2);
  return data === undefined ? trigger.instructions : `${trigger.instructions}\n\nTrigger data:\n${data}`;
}

/** How a run recorded its result, in words, for its work details. */
export function automationResultRecord(text: string): string | undefined {
  const result = parseAutomationDefinitionResult(text);
  if (result === null) return undefined;
  if (result.outcome === "verified" || result.outcome === "account_verified") {
    return "A check was reported; the agent's task was not completed.";
  }
  const outcome = result.outcome === "failed" ? "failed" : "completed";
  const blocker = result.blocker === undefined ? "" : `, blocked by a ${result.blocker.replace(/_/gu, " ")}`;
  return `Recorded as ${outcome}${blocker}${result.deliver ? "" : ", not sent to destinations"}.`;
}

export function automationResultText(text: string): string | undefined {
  return parseAutomationDefinitionResult(text)?.finalOutput;
}

export function slackLinksToMarkdown(text: string): string {
  let fence: string | null = null;
  return outsideInlineCode(text, segment => segment.split("\n").map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (marker) {
      if (fence === null) fence = marker[1]!;
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && marker[2]!.trim() === "") fence = null;
      return line;
    }
    return fence === null ? slackLinksInText(line) : line;
  }).join("\n"));
}

/**
 * An automation bound for Slack writes its result in Slack markup, and the run
 * history shows that same canonical text. Markdown prints Slack's link, mention
 * and bold syntax literally and folds its single line breaks into one
 * paragraph, so the transcript translates the markup for display only. The
 * stored result, and what every destination receives, is unchanged. Code,
 * fenced or inline, is shown exactly as written.
 */
export function slackMarkupToMarkdown(text: string): string {
  // Single-star emphasis is markdown italics but Slack bold. It reads as Slack
  // unless the result already uses markdown's own bold, links or headings.
  const slackEmphasis = !/\*\*|~~|\[[^\]\n]+\]\([^)\s]+\)|^#{1,6}\s/mu.test(text);
  let fenced = false;
  const lines = text.split("\n");
  return lines.map((line, index) => {
    if (/^[ \t]*```/u.test(line)) {
      fenced = !fenced;
      return line;
    }
    if (fenced) return line;
    const formatted = outsideInlineCode(line, segment => {
      const converted = slackTokensToMarkdown(segment);
      return slackEmphasis ? converted
        .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/gu, "$1**$2**")
        .replace(/(^|[^\w~])~(?=\S)([^~\n]*?\S)~(?![\w~])/gu, "$1~~$2~~") : converted;
    }).replace(/^([ \t]*)[•◦▪][ \t]+/u, "$1- ");
    // Slack, email and plain text all keep a single line break; markdown needs
    // a hard break to do the same.
    const next = lines[index + 1];
    return line.trim() && next !== undefined && next.trim() && !/^[ \t]*```/u.test(next)
      ? `${formatted}  `
      : formatted;
  }).join("\n");
}

/** A code span closes only on a backtick run as long as the one that opened it. */
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu;

function outsideInlineCode(line: string, transform: (segment: string) => string): string {
  let formatted = "";
  let from = 0;
  for (const code of line.matchAll(INLINE_CODE)) {
    formatted += transform(line.slice(from, code.index)) + code[0];
    from = code.index + code[0].length;
  }
  return formatted + transform(line.slice(from));
}

function slackTokensToMarkdown(text: string): string {
  return slackLinksInText(text)
    .replace(/<@[A-Za-z0-9_]+\|([^>]+)>/gu, "@$1")
    // A report line names the person right after a bare mention ("<@U1> Mukul
    // Bhatt: shipped it"), so there the raw member ID adds nothing. Anywhere
    // else the mention keeps a placeholder so the line still addresses someone.
    .replace(/<@[A-Za-z0-9_]+>[ \t]*(?=\p{Lu}[\p{L}'.-]*(?:[ \t]+\p{Lu}[\p{L}'.-]*){0,2}[ \t]*[:(\u2013\u2014])/gu, "")
    .replace(/<@[A-Za-z0-9_]+>/gu, "@member")
    .replace(/<#[A-Za-z0-9_]+\|([^>]+)>/gu, "#$1")
    .replace(/<#[A-Za-z0-9_]+>/gu, "#channel")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gu, "@$1")
    .replace(/<![^|>]+\|([^>]+)>/gu, "$1");
}

function slackLinksInText(text: string): string {
  return text.replace(/<((?:https?|mailto):[^|>\s]+)\|([^>\r\n]+)>/gu, (_match, url: string, label: string) =>
    `[${label.trim().replace(/([\\[\]])/gu, "\\$1")}](${url.replaceAll("(", "%28").replaceAll(")", "%29")})`);
}
