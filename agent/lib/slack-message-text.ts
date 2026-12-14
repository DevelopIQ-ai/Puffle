export const SLACK_TEXT_OMITTED = "[additional content omitted]";

/** Visible Slack content only. Action values and hidden metadata are excluded. */
export function slackMessageText(raw: Record<string, unknown>, fallbackText = ""): string {
  let remaining = 1_000;
  let omitted = false;
  const take = (values: unknown[]) => {
    if (values.length > 100) omitted = true;
    return values.slice(0, 100);
  };
  const plain = (value: unknown): string => typeof value === "string" ? value : "";
  const join = (parts: string[]) => parts.filter(Boolean).join("\n");
  function render(value: unknown, depth = 0): string {
    if (depth > 12 || --remaining < 0) return SLACK_TEXT_OMITTED;
    if (Array.isArray(value)) return join(take(value).map((part) => render(part, depth + 1)));
    if (!record(value)) return "";
    const child = (part: unknown) => render(part, depth + 1);
    switch (value.type) {
      case "text": case "plain_text": case "mrkdwn": case "markdown":
        return plain(value.text);
      case "user": return typeof value.user_id === "string" ? `<@${value.user_id}>` : "";
      case "usergroup": return typeof value.usergroup_id === "string" ? `<!subteam^${value.usergroup_id}>` : "";
      case "broadcast": return typeof value.range === "string" ? `<!${value.range}>` : "";
      case "link": return plain(value.text) || plain(value.url);
      case "emoji": return typeof value.name === "string" ? `:${value.name}:` : "";
      case "date": return plain(value.fallback);
      case "rich_text_section": case "rich_text_quote": case "rich_text_preformatted":
        return Array.isArray(value.elements) ? take(value.elements).map(child).join("") : "";
      case "rich_text": case "rich_text_list": case "context": case "actions": case "carousel":
        return child(value.elements);
      case "section": return join([child(value.text), child(value.fields), child(value.accessory)]);
      case "header": case "button": return child(value.text);
      case "image": return join([child(value.title), plain(value.alt_text)]);
      case "video": return join([child(value.title), child(value.description)]);
      case "table": case "data_table": return join([child(value.caption), child(value.rows)]);
      case "raw_text": return plain(value.text);
      case "raw_number": return typeof value.value === "number" ? String(value.value) : "";
      case "card": return join([child(value.title), child(value.subtitle), child(value.body), child(value.subtext), child(value.actions)]);
      case "container": return join([child(value.title), child(value.subtitle), child(value.child_blocks)]);
      default: return "";
    }
  }
  const attachments = Array.isArray(raw.attachments) ? take(raw.attachments).filter(record).map((attachment) => {
    const fields = Array.isArray(attachment.fields) ? take(attachment.fields).filter(record)
      .map((field) => join([plain(field.title), plain(field.value)])) : [];
    const shared = Array.isArray(attachment.message_blocks) ? take(attachment.message_blocks).filter(record)
      .filter((part) => record(part.message)).map((part) => {
        const message = part.message as Record<string, unknown>;
        return join([plain(message.text), render(message.blocks)]);
      }) : [];
    return join([plain(attachment.pretext), plain(attachment.title), plain(attachment.text), ...fields,
      render(attachment.blocks), ...shared, plain(attachment.footer)]) || plain(attachment.fallback);
  }) : [];
  // Top-level text may only be a notification summary. Keep visible blocks and
  // attachments even when that fallback is nonempty, without repeating copies.
  const result = [...new Set([plain(raw.text), plain(raw.markdown_text), render(raw.blocks), ...attachments]
    .map((text) => text.trim()).filter(Boolean))].join("\n") || fallbackText || "[message without text]";
  return omitted ? `${result}\n${SLACK_TEXT_OMITTED}` : result;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
