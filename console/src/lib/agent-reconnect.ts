import type { Agent } from "@/lib/console-api";
import { connectionDisplayName } from "../../../agent/lib/connection-display-name";

export type AgentDependency = NonNullable<Agent["health"]>["dependencies"][number];

/**
 * The dependency failures a reconnect repairs. A permission, outage or
 * unknown-outcome failure needs something else, so it never asks for one.
 */
const RECONNECT_CODES = new Set(["authentication_rejected", "authorization_incomplete", "connection_missing"]);

/** Whether a reconnect of the same account is what this failure needs. */
export function reconnectFixes(code: string): boolean {
  return RECONNECT_CODES.has(code);
}

/** The plugin slug in an agent dependency such as "linear.user.primary". */
export function dependencyPluginSlug(connection: string): string {
  return connection.split(".")[0] ?? connection;
}

export function agentBlocker(agent: Agent): AgentDependency | null {
  if (!agent.health?.blockedAt) return null;
  const dependencies = agent.health.dependencies;
  return dependencies.find((dependency) => RECONNECT_CODES.has(dependency.code))
    ?? dependencies.find((dependency) => dependency.code === "outcome_unknown")
    ?? dependencies[0] ?? null;
}

export function agentReconnectConnections(agent: Agent): string[] {
  if (!agent.health?.blockedAt) return [];
  return agent.health.dependencies
    .filter((dependency) => RECONNECT_CODES.has(dependency.code))
    .map((dependency) => dependency.connection);
}

/** The plugins a blocked agent is waiting on to be reconnected, by slug. */
export function agentReconnectPlugins(agent: Agent): string[] {
  return agentReconnectConnections(agent).map(dependencyPluginSlug);
}

/** The account a dependency connection names, as the "owner.name" a plugin's accounts carry. */
export function dependencyAccountKey(connection: string): string {
  return connection.split(".").slice(1).join(".");
}

export function agentReconnectAccounts(agents: readonly Agent[]): ReadonlyMap<string, ReadonlySet<string>> {
  const accounts = new Map<string, Set<string>>();
  for (const connection of agents.flatMap(agentReconnectConnections)) {
    const plugin = dependencyPluginSlug(connection);
    const key = dependencyAccountKey(connection);
    const required = accounts.get(plugin) ?? new Set<string>();
    required.add(key);
    accounts.set(plugin, required);
  }
  return accounts;
}

/** A plugin's display name from its slug. */
export function pluginDisplayName(slug: string): string {
  return connectionDisplayName(slug);
}
