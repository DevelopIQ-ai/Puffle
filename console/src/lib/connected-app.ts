import type { ChatOrigin } from "./console-api";
import { integrationLogoKey } from "./integration-logo-loader";

// Apps that do not tell us their website, by the name they register with.
const KNOWN_APP_SITES: ReadonlyMap<string, string> = new Map([
  ["devin", "https://devin.ai"],
  ["claude", "https://claude.ai"],
  ["claude code", "https://claude.ai"],
  ["claude desktop", "https://claude.ai"],
  ["chatgpt", "https://chatgpt.com"],
  ["codex", "https://openai.com"],
  ["cursor", "https://cursor.com"],
  ["windsurf", "https://windsurf.com"],
  ["zed", "https://zed.dev"],
  ["visual studio code", "https://code.visualstudio.com"],
  ["vscode", "https://code.visualstudio.com"],
  ["raycast", "https://raycast.com"]
]);

/** The website whose icon a connected app's chats show, or null for a lettered tile. */
export function connectedAppSite(origin: Pick<ChatOrigin, "label" | "site">): string | null {
  const declared = integrationLogoKey(origin.site);
  if (declared !== null) return declared;
  const name = origin.label?.trim().toLowerCase().replace(/\s+/gu, " ");
  if (!name) return null;
  return KNOWN_APP_SITES.get(name) ?? KNOWN_APP_SITES.get(name.replace(/ (ai|agent|app|cli|desktop|mcp)$/u, "")) ?? null;
}
