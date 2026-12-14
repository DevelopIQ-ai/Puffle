import { connectionRequestOrigin } from "./connection-origin";

export function sameOriginChatMutation(request: Request, env: NodeJS.ProcessEnv = process.env): boolean {
  const origin = request.headers.get("origin");
  return (origin === new URL(request.url).origin || origin === connectionRequestOrigin(request, env))
    && (!request.headers.has("sec-fetch-site") || request.headers.get("sec-fetch-site") === "same-origin");
}
