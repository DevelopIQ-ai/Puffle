import type { SlackMessage } from "eve/channels/slack";

/**
 * Slack drops bot authors before a turn exists, so two assistants can never
 * answer each other. A deployment may name trusted bot authors through
 * PUFFLE_SLACK_TRUSTED_BOT_USERS (comma-separated Slack user or bot ids) to
 * let one supervised agent talk to Puffle. Trust only opens the admission
 * gate: a trusted bot still needs an explicit @Puffle mention or a direct
 * message, and a deployment can never trust Puffle's own messages.
 */
export function trustedSlackBotIds(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set((env.PUFFLE_SLACK_TRUSTED_BOT_USERS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^[UBW][A-Z0-9]{2,}$/u.test(id)));
}

export function isTrustedSlackBot(
  message: Pick<SlackMessage, "author" | "raw">,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const author = message.author;
  if (author === undefined || !author.isBot || author.isMe) return false;
  const ids = trustedSlackBotIds(env);
  if (ids.size === 0) return false;
  const botId = typeof message.raw.bot_id === "string" ? message.raw.bot_id : undefined;
  return (author.userId !== undefined && ids.has(author.userId))
    || (botId !== undefined && ids.has(botId));
}
