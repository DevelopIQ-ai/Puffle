import type { SessionAuthContext } from "eve/context";
import { isSend } from "./turn-arrival.ts";

interface VerifiedSendIdentity {
  readonly orgId: string;
  readonly clerkUserId: string | null;
  readonly continuedFrom?: string;
}

// Only channel auth writes this handoff, after its admission checks succeed.
// Request identity keeps it local to this invocation and out of client headers.
const identities = new WeakMap<Request, VerifiedSendIdentity>();

export function rememberVerifiedSendIdentity(request: Request, principal: SessionAuthContext, orgId: string | null): void {
  if (!isSend(request) || orgId === null) return;
  const userId = principal.attributes.clerkUserId;
  identities.set(request, Object.freeze({
    orgId,
    ...(typeof principal.attributes.consoleChatContinuedFrom === "string"
      ? { continuedFrom: principal.attributes.consoleChatContinuedFrom } : {}),
    clerkUserId: principal.authenticator === "clerk" && principal.principalType === "user"
      && typeof userId === "string" && userId.length > 0 ? userId : null
  }));
}

export function verifiedSendIdentity(request: Request): VerifiedSendIdentity | undefined {
  return identities.get(request);
}
