import type { ChatOrigin } from "@/lib/console-api";
import { SlackMark, ServerMark } from "./brand-icons";
import { Hint } from "@/components/ui/hint";
import { connectedAppSite } from "@/lib/connected-app";
import { IntegrationLogo } from "./integration-logo";

const channelNames: Readonly<Record<string, string>> = {
  slack: "Slack",
  whatsapp: "WhatsApp",
  mcp: "Connected app"
};

export function ChatOriginBadge({
  origin,
  compact = false
}: {
  origin?: ChatOrigin;
  compact?: boolean;
}) {
  if (origin === undefined || origin.channel === "web") return null;
  const name = channelNames[origin.channel] ?? origin.channel;
  const sender = origin.author ?? name;
  const accessibleName = origin.author === undefined || origin.author === null
    ? origin.label === null ? name : `${name}, ${origin.label}`
    : origin.label === null ? origin.author : `${origin.author} in ${origin.label}`;
  const app = origin.channel === "mcp" ? origin.label ?? name : name;
  const site = origin.channel === "mcp" ? connectedAppSite(origin) : null;
  const mark = origin.channel === "slack"
    ? <SlackMark className="chat-origin-mark" />
    : site === null
      ? <ServerMark className="chat-origin-mark" name={app} />
      : <span className="chat-origin-mark chat-origin-logo"><IntegrationLogo address={site} name={app} /></span>;

  return (
    <Hint label={accessibleName}>
      <span aria-label={accessibleName} className={`chat-origin${compact ? " compact" : ""}`}>
        {mark}
        {!compact && <span className="chat-origin-name">{sender}</span>}
        {!compact && origin.label !== null && <span className="chat-origin-label">{origin.author === undefined || origin.author === null ? origin.label : `in ${origin.label}`}</span>}
      </span>
    </Hint>
  );
}
