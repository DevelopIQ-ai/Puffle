import { integrationAliasTarget } from "./native-connection-route.ts";
import { currentGoogleIntegration, retiredGoogleIntegration } from "./official-registrations.ts";

/** Only an explicit service selection narrows discovery; task wording may span services. */
export function selectCatalogIntegrations<T extends { slug: string; label: string | null }>(
  integrations: readonly T[], integration?: string | readonly string[]
): T[] {
  if (integration === undefined) return [...integrations];
  const selected = typeof integration === "string" ? [integration] : integration;
  return integrations.filter(item => selected.includes(item.slug));
}

type CatalogService = { slug: string; label?: string | null; connections: readonly unknown[] };

/**
 * Whether the workspace has saved an account under this slug. A retired Google
 * route keeps its accounts in the inventory with invocation disabled, so it
 * never counts: its replacement is the service to look for. A disabled account
 * on a current route still counts, so it never prompts another connection.
 */
export function savedCatalogService(integrations: readonly CatalogService[], slug: string): boolean {
  return !retiredGoogleIntegration(slug)
    && integrations.some(item => item.slug === slug && item.connections.length > 0);
}

type CatalogIntegration = {
  slug: string;
  label: string | null;
  connections?: readonly { invocationEnabled?: boolean }[];
};
type IntegrationResolution<T> =
  | { status: "resolved"; integration: T }
  | { status: "ambiguous" | "unknown"; integrations: T[] };

function serviceWords(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function resolveCatalogIntegration<T extends CatalogIntegration>(
  integrations: readonly T[], selector: string, canonicalSlug: (slug: string) => string = slug => integrationAliasTarget(slug) ?? currentGoogleIntegration(slug)
): IntegrationResolution<T> {
  const normalizedSelector = selector.normalize("NFKC").trim().toLowerCase();
  const requestedSlug = normalizedSelector.replace(/\s+/gu, "-");
  const slug = canonicalSlug(requestedSlug);
  integrations = integrations.filter(item => !retiredGoogleIntegration(item.slug));
  const exact = integrations.find(item => item.slug.toLowerCase() === requestedSlug
    && (item.connections === undefined || item.connections.length > 0))
    ?? integrations.find(item => item.slug.toLowerCase() === slug);
  // Explicit saved accounts remain inspectable even when invocation is disabled.
  if (exact && (exact.connections === undefined || exact.connections.length > 0)) {
    return { status: "resolved", integration: exact };
  }
  const hasLiveAccount = (item: T) => item.connections?.some(connection => connection.invocationEnabled !== false) ?? true;
  const eligible = integrations.filter(item => item.connections?.length === 0 || hasLiveAccount(item));
  const name = normalizedSelector.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const terms = name.split(" ").filter(Boolean);
  const candidates = terms.length === 0 ? [] : eligible.filter(item => {
    const words = new Set(serviceWords(`${item.slug} ${item.label ?? ""}`).split(" "));
    return terms.every(term => words.has(term));
  });
  const named = name === "" ? [] : eligible.filter(item =>
    serviceWords(item.slug) === name || (item.label !== null && serviceWords(item.label) === name));
  const selected = exact ?? (named.length === 1 ? named[0] : undefined);
  if (selected !== undefined) {
    if ((exact === undefined || !hasLiveAccount(selected)) && candidates.some(item => item !== selected && hasLiveAccount(item))) {
      return { status: "ambiguous", integrations: candidates.includes(selected) ? candidates : [selected, ...candidates] };
    }
    return { status: "resolved", integration: selected };
  }
  // A partial provider name is only a hint, even with one live candidate.
  return {
    status: candidates.length > 1 ? "ambiguous" : "unknown",
    integrations: candidates
  };
}

/** What the workspace has saved, for a lookup that found none under the name it was given. */
export function savedCatalogServices(integrations: readonly CatalogService[]): { service: string; label: string | null }[] {
  return integrations
    .filter(item => savedCatalogService(integrations, item.slug))
    .map(item => ({ service: item.slug, label: item.label ?? null }))
    .slice(0, 40);
}
