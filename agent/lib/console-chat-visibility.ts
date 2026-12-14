import { freshSessionOwnerIdentity, type SessionOwnerOptions } from "@puffle/memory";
import { ForbiddenError } from "eve/channels/auth";
import type { SessionAuthContext } from "eve/context";
import { memberId } from "./org.ts";

const SOURCE_HEADER = "x-puffle-continued-from";
const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;

/** Admission runs before Eve accepts work, including its session.started hooks. */
export async function admitConsoleChatVisibility(
  request: Request,
  principal: SessionAuthContext,
  readOwner = freshSessionOwnerIdentity
): Promise<SessionAuthContext> {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/eve/v1/session") return principal;
  const source = request.headers.get(SOURCE_HEADER);
  const orgId = principal.attributes.orgId;
  const personal = principal.principalType === "user" && typeof orgId === "string";
  if (!personal) {
    if (source !== null) throw new ForbiddenError({ code: "invalid_continuation", message: "only a chat owner can continue it" });
    return principal;
  }
  const body = await request.clone().json().catch(() => null) as { clientContext?: unknown } | null;
  // Older clients send history before linking its privacy. Refuse that create
  // rather than making a private transcript readable under a public default.
  if (source === null && Array.isArray(body?.clientContext) && body.clientContext.length > 0) {
    throw new ForbiddenError({ code: "continuation_source_required", message: "Reload this chat before continuing it." });
  }
  if (source !== null) {
    const owner = SESSION_ID.test(source) ? await readOwner(source) : null;
    const userId = memberId({ principalId: principal.principalId,
      ...(typeof principal.attributes.clerkUserId === "string" ? { clerkUserId: principal.attributes.clerkUserId } : {}) });
    if (owner === null || owner.tenantId !== orgId || owner.principalId === null
      || (owner.principalId !== userId && owner.principalId !== `clerk:${userId}`)) {
      throw new ForbiddenError({ code: "invalid_continuation", message: "only a chat owner can continue it" });
    }
  }
  return { ...principal, attributes: { ...principal.attributes,
    consoleChat: "1", ...(source === null ? {} : { consoleChatContinuedFrom: source }) } };
}

/** Only the console channel's verified admission sets these durable attributes. */
export function consoleChatOwnerOptions(principal: { readonly attributes?: Readonly<Record<string, unknown>> } | null | undefined): SessionOwnerOptions {
  if (principal?.attributes?.consoleChat !== "1") return {};
  const source = principal.attributes.consoleChatContinuedFrom;
  return { chat: true, ...(typeof source === "string" ? { continuedFrom: source } : {}) };
}
