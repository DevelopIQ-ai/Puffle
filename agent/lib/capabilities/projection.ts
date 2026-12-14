import type { ResolvedCapability } from "./types.ts";

// With every capability available the block measures about 1,710 tokens; the
// headroom keeps a one-line addition from failing every turn that crosses it.
export const CAPABILITY_COMPACT_TOKEN_BUDGET = 1_760;
const FORBIDDEN_KEY = /(credential|secret|token|sealed|api[_-]?key|provider[_-]?id|inbox[_-]?id|key[_-]?id)/iu;

function assertSafe(value: unknown, path = "capability"): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertSafe(entry, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEY.test(key)) throw new Error(`unsafe capability field: ${path}.${key}`);
    assertSafe(child, `${path}.${key}`);
  }
}

export function modelSafeCapability<T>(value: T): T {
  assertSafe(value);
  return value;
}

export function compactCapability(capability: ResolvedCapability) {
  return modelSafeCapability({
    id: capability.id,
    scope: capability.scope,
    summary: capability.summary,
    availability: capability.availability,
    ...(capability.identity ? { identity: capability.identity } : {}),
    ...(capability.facts ? { facts: capability.facts } : {}),
    actions: capability.actions ?? (capability.availability === "available" ? capability.supportedActions : []),
    restrictions: capability.restrictions,
    detail: capability.authoritativeRoute
  });
}

export function serializeCompactCapabilities(capabilities: readonly ResolvedCapability[], budget = CAPABILITY_COMPACT_TOKEN_BUDGET): string {
  const compacted = capabilities.map(compactCapability);
  const estimatedTokens = (value: string) => Math.ceil(value.length / 4);
  let serialized = JSON.stringify(compacted);
  if (estimatedTokens(serialized) > budget) {
    // Facts are enrichment on top of the core block; drop them before failing a turn.
    // A capability that could not keep its facts falls back to "unknown", the same
    // contract a resolver failure produces, so the model asks for detail instead of
    // trusting a bare "available" with the names stripped.
    serialized = JSON.stringify(
      compacted.map(({ facts, ...rest }) =>
        facts !== undefined && rest.availability === "available" ? { ...rest, availability: "unknown", actions: [] } : rest
      )
    );
    if (estimatedTokens(serialized) > budget) {
      throw new Error(`capability compact projection exceeds ${budget} token budget (${estimatedTokens(serialized)})`);
    }
  }
  return serialized;
}
