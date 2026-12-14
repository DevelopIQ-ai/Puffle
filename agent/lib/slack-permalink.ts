/** The address a pasted Slack link names. Slack pages need sign-in, so a link is read through Slack, never fetched. */
export type SlackPermalink = {
  host: string;
  channelId: string;
  messageTs: string | null;
  threadTs: string | null;
};

const CHANNEL = /^[CDG][A-Z0-9]{2,}$/u;
const MESSAGE = /^p(\d{10})(\d{6})$/u;
const TIMESTAMP = /^\d{10}\.\d{6}$/u;

/** Reads `https://<workspace>.slack.com/archives/<channel>[/p<ts>]`, returning null for anything else. */
export function parseSlackPermalink(value: string): SlackPermalink | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || (host !== "slack.com" && !host.endsWith(".slack.com"))) return null;
  const [archives, channelId, message, ...rest] = url.pathname.split("/").filter(Boolean);
  if (archives !== "archives" || channelId === undefined || !CHANNEL.test(channelId) || rest.length > 0) return null;
  let messageTs: string | null = null;
  if (message !== undefined) {
    const parts = MESSAGE.exec(message);
    if (parts === null) return null;
    messageTs = `${parts[1]}.${parts[2]}`;
  }
  const thread = url.searchParams.get("thread_ts");
  const threadTs = thread !== null && TIMESTAMP.test(thread) ? thread : null;
  return { host, channelId, messageTs, threadTs };
}

/** Every Slack link in a message, in order, without duplicates. Slack wraps links as `<url|label>`. */
export function slackPermalinksIn(text: string): SlackPermalink[] {
  const found = new Map<string, SlackPermalink>();
  for (const [url] of text.matchAll(/https:\/\/[^\s<>|"']+/gu)) {
    const link = parseSlackPermalink(url);
    if (link !== null) found.set(`${link.channelId}/${link.messageTs ?? ""}/${link.threadTs ?? ""}`, link);
  }
  return [...found.values()];
}

function address(link: SlackPermalink): string {
  return [`channel ${link.channelId}`,
    ...(link.messageTs === null ? [] : [`message ts ${link.messageTs}`]),
    ...(link.threadTs === null ? [] : [`thread ts ${link.threadTs}`])].join(", ");
}

/** The exclusive `before` cursor that makes `ts` the newest message of a channel page. */
export function slackBeforeCursor(ts: string): string {
  // Microseconds since 1970 stay exact in a double (well under 2^53).
  const [seconds, micros] = ts.split(".") as [string, string];
  const next = Number(seconds) * 1_000_000 + Number(micros) + 1;
  return `${Math.floor(next / 1_000_000)}.${String(next % 1_000_000).padStart(6, "0")}`;
}

const CONNECTED = "load the slack_search skill and read it through the requesting person's connected Slack account with run";
const ROUTE = "In a Slack turn, read the current thread with memory action thread, and a top-level message in the current " +
  "channel with memory action channel, passing before as the message ts plus one microsecond so the page starts at it. " +
  `Otherwise ${CONNECTED}.`;

/** What a model is told instead of a Slack sign-in page. */
export function slackPermalinkGuidance(link: SlackPermalink): string {
  return `This is a Slack link, and Slack pages require sign-in, so it was not fetched. It names ${address(link)}. ` +
    `${ROUTE} Do not render this page or report the message as unreadable before trying those routes.`;
}

/** Where the current Slack message sits, so each link gets the one read that can open it. */
export type SlackLocation = { channelId: string; threadTs: string };

function route(link: SlackPermalink, here: SlackLocation): string {
  if (link.channelId !== here.channelId) return `another channel: ${CONNECTED}`;
  const thread = link.threadTs ?? link.messageTs;
  if (thread === here.threadTs) return "this thread: read it with memory action thread";
  if (link.messageTs === null) return "this channel: read it with memory action channel";
  if (link.threadTs === null || link.threadTs === link.messageTs) {
    return `this channel: read it with memory action channel and before ${slackBeforeCursor(link.messageTs)}, which starts the page at that message`;
  }
  return `a reply in another thread of this channel, which memory cannot open: ${CONNECTED}`;
}

/** Turn context for a Slack message that links other Slack messages. Keyword search cannot open a specific message. */
export function slackPermalinkContext(links: readonly SlackPermalink[], here: SlackLocation): string {
  const named = links.map(link => `${address(link)} (${route(link, here)})`);
  return `The current Slack message links Slack messages: ${named.join("; ")}. Read each linked message before answering ` +
    "and do not guess its content. If a read is denied or the channel is not found, say the person's Slack account cannot read it.";
}
