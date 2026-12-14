import { query } from "./db";

export interface AutomationConnectionTarget {
  connection: string;
  resource: string;
  locator: string;
  identity: Record<string, string>;
}

/** Provider-specific proof is checked by the connector, not by storage. */
export function validateAutomationConnectionTargets(value: unknown): AutomationConnectionTarget[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) throw new Error("Connection targets are invalid");
  const targets: AutomationConnectionTarget[] = value.map(target => {
    if (target === null || typeof target !== "object" || Array.isArray(target)
      || Object.keys(target).some(key => !["connection", "resource", "locator", "identity"].includes(key))
      || typeof target.connection !== "string" || !/^[a-z][a-z0-9_-]{0,63}\.org\.[A-Za-z0-9_-]{1,64}$/u.test(target.connection)
      || typeof target.resource !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/u.test(target.resource)
      || typeof target.locator !== "string" || !target.locator.trim() || target.locator.length > 256
      || target.identity === null || typeof target.identity !== "object" || Array.isArray(target.identity)) throw new Error("Connection target is invalid");
    const entries = Object.entries(target.identity);
    if (entries.length === 0 || entries.length > 8 || entries.some(([key, id]) => !/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key)
      || typeof id !== "string" || !id.trim() || id.length > 128)) throw new Error("Connection target identity is invalid");
    return { connection: target.connection, resource: target.resource, locator: target.locator, identity: { ...target.identity } };
  });
  if (new Set(targets.map(target => JSON.stringify([target.connection, target.resource, target.locator]))).size !== targets.length) {
    throw new Error("Connection targets must be unique");
  }
  return targets;
}

/** Compatibility projection only; historical rows and snapshots are never rewritten. */
export function automationConnectionTargets(definition: { connectionTargets?: AutomationConnectionTarget[]; githubTargets?: AutomationGitHubTarget[] }): AutomationConnectionTarget[] | undefined {
  return definition.connectionTargets ?? definition.githubTargets?.map(target => ({ connection: target.connection,
    resource: "repository", locator: target.repository, identity: { repositoryId: target.repositoryId, ownerId: target.ownerId } }));
}

/** Keep the old reader's GitHub contract during the expand-only rollout. */
export function legacyAutomationGitHubTargets(targets: readonly AutomationConnectionTarget[]): AutomationGitHubTarget[] | undefined {
  const github = targets.filter(target => target.connection.startsWith("github.") && target.resource === "repository")
    .map(target => ({ connection: target.connection, repository: target.locator, repositoryId: target.identity.repositoryId!, ownerId: target.identity.ownerId! }));
  return github.length ? validateAutomationGitHubTargets(github) : undefined;
}

export interface AutomationGitHubTarget {
  connection: string;
  repository: string;
  repositoryId: string;
  ownerId: string;
}

/** Targets are owner-selected provider identities, never connection labels. */
export function validateAutomationGitHubTargets(value: unknown): AutomationGitHubTarget[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) throw new Error("GitHub targets are invalid");
  const targets: AutomationGitHubTarget[] = [];
  for (const target of value) {
    if (target === null || typeof target !== "object" || Array.isArray(target)
      || typeof target.connection !== "string" || !/^github\.org\.[A-Za-z0-9_-]{1,64}$/u.test(target.connection)
      || typeof target.repository !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u.test(target.repository)
      || typeof target.repositoryId !== "string" || !/^[1-9][0-9]{0,19}$/u.test(target.repositoryId)
      || typeof target.ownerId !== "string" || !/^[1-9][0-9]{0,19}$/u.test(target.ownerId)) throw new Error("GitHub target is invalid");
    targets.push({ connection: target.connection, repository: target.repository, repositoryId: target.repositoryId, ownerId: target.ownerId });
  }
  if (new Set(targets.map(target => `${target.connection}:${target.repository.toLowerCase()}`)).size !== targets.length) {
    throw new Error("GitHub targets must be unique");
  }
  return targets;
}

/** Retained account pins are identity facts, not task admission or repair state. */
export async function automationConnectionIdentity(orgId: string, automationId: string, connection: string): Promise<string | null> {
  const rows = await query<{ connection_identity: string }>(`SELECT connection_identity FROM automation_definition_dependencies
    WHERE org_id=$1 AND agent_id=$2 AND connection=$3 AND connection_identity IS NOT NULL
    ORDER BY verified_at NULLS LAST,operation_fingerprint LIMIT 1`, [orgId, automationId, connection]);
  return rows[0]?.connection_identity ?? null;
}
