import type { ModelMessage } from "ai";
import { nativeConnectionRoute } from "./native-connection-route.ts";
import { isHumanUserMessage } from "./human-messages.ts";

/** Read route choices from human messages only. A short continuation must not
 * erase a route the person already chose in this conversation. */
export function requestedConnectionRoute(messages: readonly ModelMessage[], integration: string): {
  protocol: "api" | "default"; keyOnly?: boolean; authentication?: "oauth";
} | undefined {
  const service = integration.replace(/-api$/u, "").replace(/[-_]/gu, " ");
  const provider = service.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const api = new RegExp(`\\b(?:${provider}\\s+(?:http\\s+|rest\\s+)?apis?(?:\\s+key)?|apis?(?:\\s+key)?\\s+(?:for|with)\\s+${provider}|${provider}\\s+(?:not\\s+(?:using|via)\\s+(?:mcp|oauth)\\s+but\\s+)?(?:with|using|via)\\s+(?:an?\\s+)?apis?(?:\\s+key)?)\\b`, "giu");
  const oauth = new RegExp(`\\b(?:${provider}(?:\\s+api)?\\s+(?:oauth|mcp)|(?:oauth|mcp)\\s+(?:for|with)\\s+${provider}(?:\\s+api)?|${provider}(?:\\s+api)?\\s+(?:with|using|via)\\s+(?:oauth|mcp))\\b`, "giu");
  for (const message of [...messages].reverse()) {
    if (!isHumanUserMessage(message)) continue;
    let text = (typeof message.content === "string" ? message.content : message.content
      .filter(part => part.type === "text").map(part => part.text).join(" ")).replace(/[-_]/gu, " ");
    const original = text;
    // A negated choice is not permission to select that route or resurrect an
    // older choice. Leave it to the normal flow to request clarification.
    const denied = new RegExp(`\\b(?:don't|dont|do not|never)\\s+(?:use|connect|choose)\\s+(?:the\\s+)?${provider}\\s+(?:apis?|oauth|mcp)\\b`, "giu");
    const rejected = [...text.matchAll(denied)].length > 0;
    text = text.replace(denied, " ");
    // The rejected side of "instead of" is not the selected route.
    text = text.replace(new RegExp(`\\b(?:instead of|rather than|not)\\s+(?:${provider}\\s+)?(?:apis?(?:\\s+key)?|oauth|mcp)\\b`, "giu"), " ");
    const apiMatch = [...text.matchAll(api)].at(-1);
    const apiIndex = apiMatch?.index ?? -1;
    // A mention such as "Granola OAuth keeps failing" is evidence about the
    // old route, not a new choice. Only an affirmative directive changes it.
    const oauthMatch = [...text.matchAll(oauth)].filter(match => text.trim() === match[0]
      || /\b(?:use|choose|connect|reconnect|prefer|want|switch to)\s+(?:the\s+)?$/iu.test(text.slice(0, match.index))).at(-1);
    const oauthIndex = oauthMatch?.index ?? -1;
    if (apiIndex >= 0 || oauthIndex >= 0) {
      if (oauthMatch && (apiIndex <= oauthIndex || apiIndex < oauthIndex + oauthMatch[0].length)) return {
        protocol: /\bapi\b/iu.test(oauthMatch[0]) ? "api" : "default",
        ...(/\boauth\b/iu.test(oauthMatch?.[0] ?? "") ? { authentication: "oauth" as const } : {}) };
      const keyOnly = /\bapi\s+key\b/iu.test(apiMatch?.[0] ?? "")
        || new RegExp(`\\b(?:instead of|rather than|not|no)\\s+(?:${provider}\\s+)?oauth\\b`, "iu").test(original);
      return { protocol: "api", keyOnly };
    }
    if (rejected) return { protocol: "default" };
  }
  return undefined;
}

/** Resolve only an exact catalog route, never a fuzzy provider name. The
 * caller's inventory and normal account selection still own access and scope. */
export function resolveConnectionProtocol(integration: string, protocol: "api" | "mcp" | undefined,
  integrations: readonly { slug: string; protocol: string | null }[]): string | null {
  const managed = nativeConnectionRoute(integration);
  if (managed?.slug.endsWith("-composio")) integration = managed.slug;
  if (protocol === undefined) return integration;
  const current = integrations.find(candidate => candidate.slug === integration);
  const native = nativeConnectionRoute(integration);
  if ((current?.protocol ?? native?.protocol) === protocol) return integration;
  if (protocol === "mcp") return null;
  const slug = integration.endsWith("-api") ? integration : `${integration}-api`;
  const candidate = integrations.find(candidate => candidate.slug === slug);
  const route = nativeConnectionRoute(slug);
  return (candidate?.protocol ?? route?.protocol) === "api" ? slug : null;
}
