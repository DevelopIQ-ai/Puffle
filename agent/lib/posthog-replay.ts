import type { SessionAuthContext } from "eve/context";
import { isSend } from "./turn-arrival.ts";

export const REPLAY_HEADER = "x-posthog-session-id";
export const REPLAY_ATTRIBUTE = "puffle:replay-session-id";

/** Browser correlation only. This value never selects a user, org or chat. */
export function replaySessionId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}

/** Called only after channel authentication and addressed-session authorization. */
export function stampReplaySession(request: Request, principal: SessionAuthContext): SessionAuthContext {
  if (!isSend(request) || principal.authenticator !== "clerk") return principal;
  const id = replaySessionId(request.headers.get(REPLAY_HEADER));
  const attributes = { ...principal.attributes };
  delete attributes[REPLAY_ATTRIBUTE];
  if (id) attributes[REPLAY_ATTRIBUTE] = id;
  return { ...principal, attributes };
}
