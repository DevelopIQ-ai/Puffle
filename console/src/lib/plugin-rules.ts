/**
 * The rules over a workspace's plugins, as rows a person can read and change.
 *
 * Executor keeps a rule as a pattern and an action name. Neither is a thing to
 * put in front of somebody, so this turns one row into the service it belongs
 * to, the action it covers, and which of three answers is currently true. Only
 * the workspace's own rules are here: a personal rule belongs to whoever wrote
 * it, and the two rules that would lock the workspace out of its own settings
 * are not offered at all.
 */
import type {
  ConnectionScope,
  ExternalIntegration,
  ExternalInventory,
  ExternalPolicy,
  RuleChoice
} from "./console-api";

export interface RuleRow {
  id: string;
  /** The service's name as the catalogue shows it. */
  service: string;
  slug: string;
  /** The tool the rule covers, with executor's owner and connection wildcards dropped. */
  action: string;
  /** The same act in a reader's words: `issues.create` reads as `create issues`. */
  label: string;
  choice: RuleChoice;
}

/** One live connector tool together with its effective permission for a scope. */
export interface ToolRuleRow {
  id: string;
  slug: string;
  tool: string;
  label: string;
  description: string | null;
  readOnly: boolean | null;
  destructive: boolean | null;
  choice: RuleChoice | "mixed";
  /** False means Executor's safe default is being shown rather than an override. */
  configured: boolean;
}

export const RULE_LABELS: Record<RuleChoice, string> = {
  always: "Always run",
  ask: "Requires confirmation",
  never: "Never"
};

const CHOICES: Record<string, RuleChoice> = {
  approve: "always",
  require_approval: "ask",
  block: "never"
};

/** Executor's own tools are never a rule a workspace edits: the edit needs them. */
const RESERVED = "executor";

export function ruleRows(inventory: ExternalInventory, query = ""): RuleRow[] {
  if (inventory.status !== "ready") return [];
  const labels = new Map(inventory.integrations.map((integration) => [integration.slug, integration.label ?? integration.slug]));
  const needle = query.trim().toLowerCase();
  const rows = inventory.policies
    .flatMap((policy) => {
      const row = readRule(policy, labels);
      if (row === null) return [];
      if (needle.length > 0 && !`${row.service} ${row.action}`.toLowerCase().includes(needle)) return [];
      return [row];
    })
    .sort((left, right) => left.service.localeCompare(right.service) || left.action.localeCompare(right.action));
  return told(rows);
}

/**
 * Rows a reader cannot tell apart get back what they act on.
 *
 * On prod, one card carried three rows all reading "remove", because
 * `connections.remove`, `integrations.remove` and `policies.remove` share a last
 * word. A row whose act already names what it acts on (`deletePet` reads as
 * "delete pet") needs nothing more, so the group is put back where the act is a
 * bare verb, and where two rows on the same service would otherwise read alike.
 */
function told(rows: RuleRow[]): RuleRow[] {
  const named = rows.map((row) => ({
    row,
    label: bareVerb(row.label) ? withGroup(row.action) : row.label
  }));
  const seen = new Map<string, number>();
  for (const { row, label } of named) {
    const key = `${row.slug}\u0000${label}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return named.map(({ row, label }) => {
    if ((seen.get(`${row.slug}\u0000${label}`) ?? 1) < 2) return { ...row, label };
    // A group can still collide with an action's own words: `connections.remove`
    // and `connections.removeConnections` both read as "remove connections".
    // The tool address is the last distinction, so keep it as a small qualifier
    // rather than leaving two controls that look the same.
    return { ...row, label: `${label} (${row.action})` };
  });
}

/** Whether the act is one word, and so says nothing about what it acts on. */
function bareVerb(label: string): boolean {
  return !label.includes(" ") && label !== "everything";
}

function readRule(policy: ExternalPolicy, labels: Map<string, string>): RuleRow | null {
  if (policy.owner !== "org" || policy.pattern === "*") return null;
  const choice = CHOICES[policy.action];
  if (choice === undefined) return null;
  const [slug, owner, _connection, ...tool] = policy.pattern.split(".");
  if (slug === undefined || slug === RESERVED) return null;
  // The two segments after the service are the account the rule holds for, and
  // a rule written for every account of a service says so in words instead.
  const action = owner === "org" || owner === "user"
    ? tool.join(".")
    : policy.pattern.split(".").slice(1).filter((segment) => segment !== "*").join(".");
  return {
    id: policy.id,
    service: labels.get(slug) ?? slug,
    slug,
    action: action === "" ? "everything" : action,
    label: action === "" ? "everything" : plainAction(action),
    choice
  };
}

/**
 * One service's rules, for that service's own card.
 *
 * Permissions live where the plugin lives: somebody looking at Granola wants to
 * know what Puffle may do in Granola, not to read one long list of every rule in
 * the workspace and find the granola ones in it.
 */
export function pluginRules(inventory: ExternalInventory, slug: string): RuleRow[] {
  return ruleRows(inventory).filter((row) => row.slug === slug);
}

/**
 * Every tool the connector exposes, not only tools that already have a policy
 * row. Shared and personal accounts have different addresses in Executor, so a
 * permission screen never pretends a personal choice changes a shared account.
 */
export function pluginToolRules(
  inventory: ExternalInventory,
  slug: string,
  scope: ConnectionScope
): ToolRuleRow[] {
  if (inventory.status !== "ready") return [];
  const integration = inventory.integrations.find((candidate) => candidate.slug === slug);
  if (integration === undefined) return [];
  const targets = permissionTargets(integration, scope);
  if (targets.length === 0) return [];
  return (integration.tools ?? []).map((tool) => {
    const effective = targets.map((target) => effectiveChoice(inventory.policies, target, tool, inventory.isolation === "executor"));
    const first = effective[0];
    const mixed = effective.some((entry) => entry.choice !== first?.choice);
    const choice: RuleChoice | "mixed" = mixed ? "mixed" : first?.choice ?? defaultChoice(tool);
    return {
      id: `${scope}:${tool.name}`,
      slug,
      tool: tool.name,
      label: plainAction(tool.name),
      description: tool.description,
      readOnly: tool.readOnly,
      destructive: tool.destructive,
      choice,
      configured: effective.length > 0 && effective.every((entry) => entry.configured)
    };
  }).sort((left, right) => left.label.localeCompare(right.label) || left.tool.localeCompare(right.tool));
}

/**
 * The rows a permission list shows, in the order it shows them.
 *
 * A tool Puffle names in chat must be findable, so a search matches its words,
 * its address and its description. Rows someone changed, and rows that refuse
 * the tool, come first: those are the ones a person comes looking for, and a
 * long list must never hide them behind "View more".
 */
export function visibleToolRules(rows: ToolRuleRow[], query = ""): ToolRuleRow[] {
  const needle = query.trim().toLowerCase();
  const matching = needle.length === 0 ? rows : rows.filter((row) =>
    `${row.label} ${row.tool} ${row.description ?? ""}`.toLowerCase().includes(needle));
  const standsOut = (row: ToolRuleRow) => row.configured || row.choice === "never";
  return matching
    .map((row, index) => ({ row, index }))
    .sort((left, right) => Number(standsOut(right.row)) - Number(standsOut(left.row)) || left.index - right.index)
    .map(({ row }) => row);
}

function permissionTargets(integration: ExternalIntegration, scope: ConnectionScope): string[] {
  if (scope === "workspace") {
    return integration.connections
      .filter((connection) => connection.member === null)
      .map((connection) => `${integration.slug}.org.${connection.name}`);
  }
  return integration.connections
    .filter((connection) => connection.member !== null)
    .map((connection) => `${integration.slug}.user.${connection.name}`);
}

function effectiveChoice(
  policies: ExternalPolicy[],
  target: string,
  tool: NonNullable<ExternalIntegration["tools"]>[number],
  delegated: boolean
): { choice: RuleChoice; configured: boolean } {
  const address = `${target}.${tool.name}`;
  const native = tool.permissions?.find((permission) =>
    target === `${target.split(".")[0]}.${permission.owner}.${permission.connection}`
  );
  if (native) return { choice: CHOICES[native.action]!, configured: native.source === "user" };
  const applicable = policies
    .filter((policy) => (policy.owner === "org" || (delegated && policy.owner === "user")) && policyChoice(policy) !== null && matches(policy.pattern, address));
  // Pick one order for the complete set. Mixing position and specificity for
  // individual pairs makes the comparator non-transitive in partial inventories.
  const positioned = applicable.every((policy) => policy.position !== undefined);
  applicable.sort((left, right) => {
    if (positioned) {
      return left.position! < right.position! ? -1 : left.position! > right.position! ? 1 : left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    }
    return specificity(right.pattern) - specificity(left.pattern);
  });
  // Each owner contributes its first match. A personal rule can tighten, but
  // never weaken, the workspace's guardrail. Inventories without complete
  // positions retain their existing specificity order.
  const selected = new Map<string, RuleChoice>();
  for (const policy of applicable) {
    if (!selected.has(policy.owner)) selected.set(policy.owner, policyChoice(policy)!);
  }
  if (selected.size === 0) return { choice: defaultChoice(tool), configured: false };
  const choices = [...selected.values()];
  return { choice: choices.includes("never") ? "never" : choices.includes("ask") ? "ask" : "always", configured: true };
}

function policyChoice(policy: ExternalPolicy): RuleChoice | null {
  return CHOICES[policy.action] ?? null;
}

function defaultChoice(_tool: NonNullable<ExternalIntegration["tools"]>[number]): RuleChoice {
  // Without resolved metadata, unknown plugin defaults must not promise permission.
  return "ask";
}

/** A policy `*` is one address segment, except a final star covers the rest. */
function matches(pattern: string, address: string): boolean {
  const wanted = pattern.split(".");
  const actual = address.split(".");
  if (wanted.at(-1) === "*" && actual.length >= wanted.length) {
    return wanted.slice(0, -1).every((segment, index) => segment === "*" || segment === actual[index]);
  }
  return wanted.length === actual.length && wanted.every((segment, index) => segment === "*" || segment === actual[index]);
}

function specificity(pattern: string): number {
  return pattern.split(".").reduce((score, segment) => score + (segment === "*" ? 0 : 1), 0);
}

/**
 * The act itself in words: `pet.deletePet` reads as `delete pet`.
 *
 * The groups a service files its tools under are its own filing, not something a
 * reader needs, so only the last part survives. The full address is still what
 * the control is named, so two rules that read alike are still distinguishable.
 */
export function plainAction(action: string): string {
  return inWords(action.split(".").at(-1) ?? action);
}

/** The act with the group it is filed under, for rows that read alike without it. */
function withGroup(action: string): string {
  const parts = action.split(".").filter((segment) => segment !== "");
  const upon = inWords(parts.at(-2) ?? "");
  const act = plainAction(action);
  return upon === "" ? act : `${act} ${upon}`;
}

function inWords(segment: string): string {
  return segment
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .toLowerCase()
    .trim();
}
