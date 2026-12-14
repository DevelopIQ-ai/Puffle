import type { ChatOrigin } from "./console-api";

/**
 * Channel adapters give Eve an envelope with delivery context around the text.
 * The model needs that context, but a person reopening the chat needs only the
 * message they wrote. Keep an unrecognised envelope intact so no message is
 * silently changed by the console.
 */
export function channelMessageText(text: string, origin: ChatOrigin | undefined): string {
  if (origin === undefined || origin.channel === "web") return text;

  const escapedChannel = origin.channel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const envelope = new RegExp(
    `^<${escapedChannel}_message>\\s*[\\s\\S]*?<content>\\s*([\\s\\S]*?)\\s*</content>\\s*</${escapedChannel}_message>$`
  );
  const content = envelope.exec(text)?.[1];
  if (content !== undefined) return origin.channel === "slack" ? withoutLeadingSlackMention(content) : content;

  if (origin.channel !== "slack") return text;
  const body = latestSlackMessageText(text);
  if (body === undefined) return text;
  return body;
}

/**
 * Who wrote this channel message, as Slack's envelope names them. Eve puts the
 * sender's user id in the latest `<slack_message>` block, and their names only
 * when it could read the profile.
 */
export function slackMessageSender(text: string): { readonly id?: string; readonly name?: string } | undefined {
  const envelope = [...text.matchAll(/<slack_message(?:_edit)?>\s*([\s\S]*?)\s*<\/slack_message(?:_edit)?>/gu)].at(-1)?.[1];
  if (envelope === undefined) return undefined;
  const sender = /<sender>([\s\S]*?)<\/sender>/u.exec(envelope)?.[1];
  const id = sender === undefined
    ? /\bsender_id:\s*([A-Za-z0-9_-]+)/u.exec(envelope)?.[1]
    : /(?:^|\s)id:\s*([A-Za-z0-9_-]+)/u.exec(sender)?.[1];
  const name = sender === undefined ? undefined
    : (/(?:^|\n)\s*real_name:\s*([^\n]+)/u.exec(sender)?.[1] ?? /(?:^|\n)\s*display_name:\s*([^\n]+)/u.exec(sender)?.[1])?.trim();
  return { ...(id === undefined ? {} : { id }), ...(name === undefined || name.length === 0 ? {} : { name }) };
}

/** Everyone who wrote in a chat, and whether that list covers its whole history. */
export interface ChatSenderIds {
  readonly ids: ReadonlySet<string>;
  /**
   * True only when the server read every stored message. The loaded page of
   * history can be a recent slice that leaves out earlier writers.
   */
  readonly complete: boolean;
}

/**
 * Attributes one message of a channel chat to the person who wrote it. The
 * chat's stored `author` is one name for the whole conversation, so it names a
 * message only when the chat's complete sender list says nobody else could
 * have written it: the chat has one sender, or every other sender is already
 * named. Otherwise the message keeps the channel and drops the name rather
 * than crediting the wrong person.
 */
export function channelMessageOrigin(text: string, origin: ChatOrigin, senders: ChatSenderIds): ChatOrigin {
  if (origin.channel !== "slack") return origin;
  const sender = slackMessageSender(text);
  const known = sender?.name ?? (sender?.id === undefined ? undefined : origin.senders?.[sender.id]);
  if (known !== undefined) return { ...origin, author: known };
  const author = origin.author ?? null;
  if (!senders.complete || author === null || sender?.id === undefined || !senders.ids.has(sender.id)) return { ...origin, author: null };
  if (senders.ids.size === 1) return origin;
  const named = origin.senders ?? {};
  const unnamed = [...senders.ids].filter((id) => named[id] === undefined);
  const authorNamed = Object.values(named).includes(author);
  return unnamed.length === 1 && unnamed[0] === sender.id && !authorNamed ? origin : { ...origin, author: null };
}

/** The distinct Slack senders of a chat's messages, for `channelMessageOrigin`. */
export function slackChatSenders(texts: Iterable<string>): { readonly ids: Set<string> } {
  const ids = new Set<string>();
  for (const text of texts) {
    const id = slackMessageSender(text)?.id;
    if (id !== undefined) ids.add(id);
  }
  return { ids };
}

/**
 * The people to show for a channel chat: those who wrote in it first, starting
 * with its author, then anyone only mentioned, such as Puffle itself. The
 * sidebar shows two, so a thread two people wrote in shows both of them.
 */
export function chatPeople(origin: ChatOrigin | undefined): string[] {
  if (origin === undefined) return [];
  const writers = Object.values(origin.senders ?? {});
  const author = origin.author ?? null;
  const first = author !== null && writers.includes(author) ? [author] : [];
  return [...new Set([...first, ...writers, ...(origin.participants ?? [])]
    .map((name) => name.trim())
    .filter((name) => name.length > 0))];
}

/** Extract the latest Slack event when Eve prepends earlier thread context. */
function latestSlackMessageText(text: string): string | undefined {
  const envelopes = [...text.matchAll(/<slack_message>\s*([\s\S]*?)\s*<\/slack_message>/gu)];
  const slackEnvelope = envelopes.at(-1)?.[1];
  if (slackEnvelope === undefined) return undefined;
  const bot = /\bbot_user_id:\s*(\S+)/u.exec(slackEnvelope)?.[1];
  const content = /<content>\s*([\s\S]*?)\s*<\/content>/u.exec(slackEnvelope)?.[1];
  const body = content ?? /\bteam_id:\s*\S+\s+([\s\S]+)$/u.exec(slackEnvelope)?.[1];
  if (bot === undefined || body === undefined) return undefined;
  // Public Slack conversations reach Puffle through a leading app mention.
  // Prefer the verified bot id, with a narrow fallback for older envelopes
  // that did not preserve it.
  return withoutLeadingSlackMention(body.replace(new RegExp(`^<@${escapeRegExp(bot)}>\\s*`, "u"), ""));
}

/*
 * Model-emitted grounding tokens are provider plumbing, not answer text.
 * Stored history strips them in the agent's transcript projection; live
 * events still carry them, so rendered text drops them here to match. The
 * one implementation lives in the agent so stored and live text always
 * sanitize identically.
 */
import { stripModelCitationTokens } from "../../../agent/lib/model-citation-marks";
export { stripModelCitationTokens };

/** The mock model echoes its full request. Keep that test-only envelope out of a human transcript. */
export function channelAssistantMessageText(text: string, origin: ChatOrigin | undefined): string {
  const clean = stripModelCitationTokens(text);
  const echo = /^echo:\s+([\s\S]+)$/u.exec(clean)?.[1];
  if (echo === undefined) return clean;
  const message = channelMessageText(echo, origin);
  return message === echo ? clean : message;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function withoutLeadingSlackMention(text: string): string {
  return text.replace(/^<@[A-Za-z0-9_-]+>\s*/u, "").trim();
}
