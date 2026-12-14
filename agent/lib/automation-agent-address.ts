import { createHash } from "node:crypto";
import { automationAgentAliasMatches } from "./automation-agent-mention-pattern";

export function automationAgentMention(name: string): string {
  const handle = name.normalize("NFKC").trim().toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "");
  return `@${handle || `agent-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`}`;
}

export function hasAutomationAgentMention(text: string): boolean {
  return /(?:^|[\s(])@[\p{L}\p{N}]/u.test(text);
}

export function automationAgentNameMatches(name: string, text: string, legacyName?: string): Array<{ start: number; end: number }> {
  return automationAgentAliasMatches([name, ...(legacyName ? [legacyName] : [])].flatMap(alias =>
    [`@${alias.normalize("NFKC").trim()}`, automationAgentMention(alias)]), text);
}

export function automationAgentDeliveryText(name: string, result: string, mention?: string): string {
  return mention === undefined ? result : `${name}\n\n${result}\n\nReply with ${mention} followed by your request to invoke this agent.`;
}
