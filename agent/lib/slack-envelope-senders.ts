/**
 * Reads who wrote a stored Slack message from the envelope Eve wrapped it in.
 *
 * Only the envelope's own header fields count. Eve escapes block tags inside
 * message content (`<sender>` becomes `&lt;sender>`), so text a person pasted
 * into a message, such as a log with `sender_id:` or `team_id:` in it, cannot
 * look like a header here. Callers pass only user messages, never assistant
 * replies, which Eve does not escape.
 */
const CURRENT_SENDER = /<slack_message(?:_edit)?>\n<sender>\ntype: user\nid: ([A-Z0-9]{2,32})\n/gu;
const CURRENT_TEAM = /<thread>\nteam_id: ([A-Z0-9]{2,32})\n/gu;
// Envelopes from older Eve releases put the header on the opening line.
const LEGACY_SENDER = /<slack_message>\s*(?:sender_type: user\s+)?sender_id: ([A-Z0-9]{2,32})\s/gu;
const LEGACY_TEAM = /<slack_message>(?:\s*[a-z_]+: [^\s<]+)*?\s*team_id: ([A-Z0-9]{2,32})\s/gu;

export interface SlackEnvelopeSenders {
  readonly senderIds: readonly string[];
  readonly teamIds: readonly string[];
}

/** The human senders and workspaces named by one stored user message's envelopes. */
export function slackEnvelopeSenders(text: string): SlackEnvelopeSenders {
  const body = text.trimStart();
  if (!body.startsWith("<slack_message") && !body.startsWith("<slack_thread_context>")) return { senderIds: [], teamIds: [] };
  const ids = (pattern: RegExp) => [...body.matchAll(pattern)].map((match) => match[1]!);
  return {
    senderIds: [...new Set([...ids(CURRENT_SENDER), ...ids(LEGACY_SENDER)])],
    teamIds: [...new Set([...ids(CURRENT_TEAM), ...ids(LEGACY_TEAM)])]
  };
}
