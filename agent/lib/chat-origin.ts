import type { SessionAuthContext } from "eve/context";

export interface ChatOrigin {
  /** Stable channel kind used by adapters and the console icon registry. */
  readonly channel: string;
  /** Human-readable provider location, such as #all-puffle. */
  readonly label: string | null;
  /** Verified display name of the person who started this channel conversation. */
  readonly author?: string | null;
  /** People the provider says are participating in this conversation. */
  readonly participants?: readonly string[];
  /**
   * Display names by the provider's user id, for each person who has spoken in
   * the conversation. The console labels every message by its own sender with
   * it, since one chat-level author cannot name several speakers.
   */
  readonly senders?: Readonly<Record<string, string>>;
  /** A concise title derived by the provider from the conversation opener. */
  readonly title?: string | null;
  /** The https origin of the app that started it, whose icon the console shows. */
  readonly site?: string | null;
}

export const WEB_CHAT_ORIGIN: ChatOrigin = { channel: "web", label: null };

const CONSOLE_AUTHENTICATORS = new Set(["clerk", "puffle-gateway", "local-dev"]);
const CHANNEL_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_ORIGIN_LABEL = 120;
const MAX_ORIGIN_PARTICIPANTS = 8;
const MAX_ORIGIN_SITE = 256;
const MAX_ORIGIN_SENDERS = 32;
const SENDER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Keeps provider details bounded before they enter the generic chat index. */
export function normalizeChatOrigin(origin: ChatOrigin | null | undefined): ChatOrigin {
  if (origin === null || origin === undefined || !CHANNEL_ID.test(origin.channel)) return WEB_CHAT_ORIGIN;
  const label = typeof origin.label === "string" ? origin.label.trim().slice(0, MAX_ORIGIN_LABEL) : "";
  const author = typeof origin.author === "string" ? origin.author.trim().slice(0, MAX_ORIGIN_LABEL) : "";
  const title = typeof origin.title === "string" ? origin.title.trim().slice(0, MAX_ORIGIN_LABEL) : "";
  const site = chatOriginSite(origin.site);
  const participants = [...new Set((origin.participants ?? [])
    .filter((participant): participant is string => typeof participant === "string")
    .map((participant) => participant.trim().slice(0, MAX_ORIGIN_LABEL))
    .filter((participant) => participant.length > 0))]
    .slice(0, MAX_ORIGIN_PARTICIPANTS);
  const senders = normalizeSenders(origin.senders);
  return {
    channel: origin.channel,
    label: label.length === 0 ? null : label,
    ...(author.length === 0 ? {} : { author }),
    ...(participants.length === 0 ? {} : { participants }),
    ...(senders === undefined ? {} : { senders }),
    ...(title.length === 0 ? {} : { title }),
    ...(site === null ? {} : { site })
  };
}

/** Bounded provider user ids mapped to trimmed display names. */
export function normalizeSenders(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const senders: Record<string, string> = {};
  let count = 0;
  for (const [id, name] of Object.entries(value)) {
    if (count >= MAX_ORIGIN_SENDERS) break;
    if (!SENDER_ID.test(id) || typeof name !== "string") continue;
    const trimmed = name.trim().slice(0, MAX_ORIGIN_LABEL);
    if (trimmed.length === 0) continue;
    senders[id] = trimmed;
    count += 1;
  }
  return count === 0 ? undefined : senders;
}

/** A public https origin, never a path, credentials or a local host. */
export function chatOriginSite(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_ORIGIN_SITE) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.port || !url.href.startsWith(`${url.origin}/`)) return null;
  const host = url.hostname;
  if (!host.includes(".") || host.endsWith(".") || /^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  return url.origin;
}

/**
 * Durable auth attributes let the channel carry its verified origin into Eve's
 * turn callbacks. `authorId` is the provider's id for this turn's speaker; it is
 * recorded with the author's name so each message can be attributed later.
 */
export function chatOriginAuthAttributes(origin: ChatOrigin & { readonly authorId?: string }): Record<string, string> {
  const normalized = normalizeChatOrigin(origin);
  const authorId = typeof origin.authorId === "string" && SENDER_ID.test(origin.authorId) ? origin.authorId : undefined;
  return {
    ...(authorId === undefined || normalized.author === undefined || normalized.author === null ? {} : { chatOriginAuthorId: authorId }),
    chatOriginChannel: normalized.channel,
    ...(normalized.label === null ? {} : { chatOriginLabel: normalized.label }),
    ...(normalized.author === undefined || normalized.author === null ? {} : { chatOriginAuthor: normalized.author }),
    ...(normalized.participants === undefined ? {} : { chatOriginParticipants: JSON.stringify(normalized.participants) }),
    ...(normalized.title === undefined || normalized.title === null ? {} : { chatOriginTitle: normalized.title }),
    ...(normalized.site === undefined || normalized.site === null ? {} : { chatOriginSite: normalized.site })
  };
}

export function chatOriginFromAuth(auth: SessionAuthContext | null | undefined): ChatOrigin | null {
  const channel = auth?.attributes?.chatOriginChannel;
  if (typeof channel !== "string" || !CHANNEL_ID.test(channel)) return null;
  const rawLabel = auth?.attributes?.chatOriginLabel;
  const rawAuthor = auth?.attributes?.chatOriginAuthor;
  const rawParticipants = auth?.attributes?.chatOriginParticipants;
  const rawTitle = auth?.attributes?.chatOriginTitle;
  const rawSite = auth?.attributes?.chatOriginSite;
  const rawAuthorId = auth?.attributes?.chatOriginAuthorId;
  return normalizeChatOrigin({
    channel,
    label: typeof rawLabel === "string" ? rawLabel : null,
    author: typeof rawAuthor === "string" ? rawAuthor : null,
    participants: parseParticipants(rawParticipants),
    senders: typeof rawAuthorId === "string" && typeof rawAuthor === "string" ? { [rawAuthorId]: rawAuthor } : undefined,
    title: typeof rawTitle === "string" ? rawTitle : null,
    site: typeof rawSite === "string" ? rawSite : null
  });
}

/** Maps the verified caller of this turn onto the console's generic channel origin. */
export function consoleChatOriginFromAuth(auth: SessionAuthContext | null | undefined): ChatOrigin | null {
  return auth?.authenticator !== undefined && CONSOLE_AUTHENTICATORS.has(auth.authenticator)
    ? WEB_CHAT_ORIGIN
    : chatOriginFromAuth(auth);
}

function parseParticipants(value: unknown): string[] {
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((participant): participant is string => typeof participant === "string") : [];
  } catch {
    return [];
  }
}
