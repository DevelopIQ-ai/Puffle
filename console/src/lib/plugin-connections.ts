import type { ExternalConnection, ExternalIntegration } from "./console-api";
import { usablePluginConnection } from "../../../agent/lib/plugin-connection-usability";
export { usablePluginConnection };

/** The executor slug a catalog plugin is known by: its own, or its card id without the catalog prefix. */
export function pluginSlug(item: { readonly id: string; readonly slug?: string }): string {
  return item.slug || item.id.replace(/^(pop-|connected-)/, "");
}

/**
 * Whether a catalog plugin works here: connected when an account behind it is
 * usable (or, for GitHub, an app installation is), needing attention when it
 * has accounts and none is usable, and available otherwise. The Plugins page
 * and the chat's `/plugins` read it the same way.
 */
export function pluginConnectionState(
  slug: string,
  held: readonly ExternalConnection[],
  githubAccounts = 0
): "connected" | "attention" | "available" {
  if (held.some((connection) => usablePluginConnection({ slug }, connection)) || (slug === "github" && githubAccounts > 0)) {
    return "connected";
  }
  return held.length > 0 ? "attention" : "available";
}

export function usablePluginConnections(integration: ExternalIntegration): ExternalConnection[] {
  return integration.connections.filter((connection) => usablePluginConnection(integration, connection));
}

/** A working older Vercel token satisfies Vercel automation prerequisites. */
export function availableAutomationPluginSlugs(integrations: readonly ExternalIntegration[]): ReadonlySet<string> {
  const slugs = new Set(integrations
    .filter((integration) => integration.connections.some((connection) => usablePluginConnection(integration, connection)))
    .map((integration) => integration.slug));
  if (slugs.has("vercel-api")) slugs.add("vercel");
  return slugs;
}

/**
 * Who a personal account belongs to. The verified Clerk user who added it wins;
 * the executor's own member id is only a fallback, as on the Integrations list.
 */
export function accountOwner(connection: ExternalConnection): string | null {
  return connection.addedBy?.userId ?? connection.member
}
