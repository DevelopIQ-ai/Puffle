import { CAPABILITY_CATEGORIES, type CapabilityCategory, type CapabilityDefinition, type CapabilityResolutionContext, type ResolvedCapability } from "./types.ts";
import { modelSafeCapability } from "./projection.ts";

const ID = /^[a-z][a-z0-9_.-]*$/u;
export const CAPABILITY_RESOLVER_TIMEOUT_MS = 2_000;

async function boundedResolve(definition: CapabilityDefinition, context: CapabilityResolutionContext, detail: boolean) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      definition.resolve(context, detail),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("capability resolver timed out")), CAPABILITY_RESOLVER_TIMEOUT_MS);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createCapabilityRegistry(definitions: readonly CapabilityDefinition[]) {
  const byId = new Map<string, CapabilityDefinition>();
  for (const definition of definitions) {
    if (!ID.test(definition.id)) throw new Error(`invalid capability id: ${definition.id}`);
    if (byId.has(definition.id)) throw new Error(`duplicate capability id: ${definition.id}`);
    if (!(CAPABILITY_CATEGORIES as readonly string[]).includes(definition.category)) {
      throw new Error(`unsupported capability category: ${String(definition.category)}`);
    }
    if (definition.safety !== "model-safe") throw new Error(`missing model-safe classification: ${definition.id}`);
    if (!/^workspace:info:[a-z]+$/u.test(definition.authoritativeRoute) && !/^[a-z_]+:[a-z_]+$/u.test(definition.authoritativeRoute)) {
      throw new Error(`invalid authoritative route: ${definition.authoritativeRoute}`);
    }
    byId.set(definition.id, Object.freeze({ ...definition }));
  }

  async function resolveOne(definition: CapabilityDefinition, context: CapabilityResolutionContext, detail: boolean): Promise<ResolvedCapability> {
    try {
      const facts = modelSafeCapability(await boundedResolve(definition, context, detail));
      const { resolve: _resolve, safety: _safety, ...metadata } = definition;
      return { ...metadata, ...facts };
    } catch {
      return {
        id: definition.id, name: definition.name, category: definition.category, scope: definition.scope,
        summary: definition.summary, supportedActions: definition.supportedActions,
        coverage: definition.coverage,
        restrictions: definition.restrictions, authoritativeRoute: definition.authoritativeRoute,
        availability: "unknown", actions: [], diagnostic: "live state could not be resolved"
      };
    }
  }

  return Object.freeze({
    definitions: Object.freeze([...byId.values()]),
    get: (id: string) => byId.get(id),
    async resolve(context: CapabilityResolutionContext, options: { category?: CapabilityCategory; detail?: boolean } = {}) {
      const selected = [...byId.values()].filter((definition) => options.category === undefined || definition.category === options.category);
      return Promise.all(selected.map((definition) => resolveOne(definition, context, options.detail === true)));
    }
  });
}

export type CapabilityRegistry = ReturnType<typeof createCapabilityRegistry>;
