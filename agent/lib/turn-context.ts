import type { SessionAuthContext } from "eve/context";
import type { OrgCaller } from "./org.ts";
import { calendarDate, validTimeZone } from "./timezone.ts";
import { isAutomationPrincipal } from "./automation-run-auth.ts";
import { chatOriginFromAuth } from "./chat-origin.ts";

function attribute(auth: SessionAuthContext | null | undefined, name: string): string | undefined {
  const value = auth?.attributes[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(trimmed) ? trimmed : undefined;
}

function email(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized !== undefined && /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/u.test(normalized) ? normalized : undefined;
}

/**
 * Calendar-day truth in the turn's own zone, not a clock. A timestamp would
 * change every turn and invalidate the tail of the prompt every time; a date
 * changes at most once a day, so requests within one local day keep a
 * byte-identical prefix. Without a known zone the day is the UTC day and
 * `timezone` is left out, so the model never mistakes UTC for the person's zone.
 */
function turnDate(
  at: Date,
  auth: SessionAuthContext | null | undefined
): { currentDate: string; timezone?: string } {
  const timezone = validTimeZone(auth?.attributes.timezone);
  return timezone === undefined
    ? { currentDate: calendarDate(at, "UTC") }
    : { currentDate: calendarDate(at, timezone), timezone };
}

/** Where a WhatsApp turn is happening: the person's private self-chat, or a chat others read too. */
function whatsAppConversation(auth: SessionAuthContext | null | undefined) {
  const chat = attribute(auth, "whatsappChat");
  if (chat !== "self" && chat !== "direct" && chat !== "group") return undefined;
  if (chat === "self") return { channel: "whatsapp", chat, audience: "private" as const };
  const origin = chatOriginFromAuth(auth);
  return {
    channel: "whatsapp",
    chat,
    audience: "shared" as const,
    ...(origin?.label ? { chatName: origin.label } : {}),
    ...(origin?.participants?.length ? { participants: origin.participants } : {})
  };
}

/** The small, explicit part of verified runtime auth and the turn clock that the model may see. */
export function projectTurnIdentity(
  caller: OrgCaller,
  auth: SessionAuthContext | null | undefined,
  at: Date = new Date()
) {
  const date = turnDate(at, auth);
  const channel = /^[a-z][a-z0-9-]{0,63}$/u.test(auth?.authenticator ?? "") ? auth?.authenticator : undefined;
  const slug = /^[a-z0-9][a-z0-9-]{0,255}$/u.test(caller.clerkOrganizationSlug ?? "")
    ? caller.clerkOrganizationSlug
    : undefined;
  const organization = { id: caller.orgId, ...(slug === undefined ? {} : { slug }) };
  const actor = { type: caller.principalType === "service" ? "service" as const : "person" as const, ...(channel ? { channel } : {}) };
  if (actor.type === "service") {
    // The model needs its own id to inspect saved settings. Project no owner,
    // run or lease fields; tools still revalidate the active run on access.
    const agentId = isAutomationPrincipal(auth) && auth?.attributes.orgId === caller.orgId
      ? attribute(auth, "automationId") : undefined;
    return { ...date, organization, actor, ...(agentId === undefined ? {} : { currentAgent: { agentId } }) };
  }

  const name = auth?.authenticator === "slack-webhook"
    ? attribute(auth, "full_name") ?? attribute(auth, "user_name")
    : auth?.authenticator === "whatsapp"
      ? attribute(auth, "full_name") ?? attribute(auth, "chatOriginAuthor")
      : undefined;
  const conversation = auth?.authenticator === "whatsapp" ? whatsAppConversation(auth) : undefined;
  const channelUserId = auth?.authenticator === "slack-webhook" ? attribute(auth, "user_id") : undefined;
  const personEmail = auth?.authenticator === "clerk" || auth?.authenticator === "slack-webhook" || auth?.authenticator === "whatsapp"
    ? email(attribute(auth, "personEmail"))
    : undefined;

  return {
    ...date,
    organization,
    actor: {
      ...actor,
      ...(name ? { name } : {}),
      ...(channelUserId ? { channelUserId } : {}),
      ...(personEmail ? { email: personEmail } : {})
    },
    ...(conversation === undefined ? {} : { conversation })
  };
}
