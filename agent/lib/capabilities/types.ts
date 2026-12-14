export const CAPABILITY_AVAILABILITIES = ["available", "unavailable", "degraded", "unknown"] as const;
export type CapabilityAvailability = (typeof CAPABILITY_AVAILABILITIES)[number];

export const CAPABILITY_CATEGORIES = [
  "tools", "agents", "channels", "integrations", "models", "skills",
  "instructions", "computer", "limits", "billing", "organization"
] as const;
export type CapabilityCategory = (typeof CAPABILITY_CATEGORIES)[number];
export type CapabilityScope = "organization" | "member" | "session" | "turn";
export type CapabilitySafety = "model-safe";

export interface CapabilityResolutionContext {
  sessionId?: string;
  turnId?: string;
}

export interface CapabilityFacts {
  availability: CapabilityAvailability;
  identity?: string;
  actions?: readonly string[];
  restrictions?: readonly string[];
  facts?: Readonly<Record<string, unknown>>;
  diagnostic?: string;
}

export interface CapabilityDefinition {
  id: string;
  name: string;
  category: CapabilityCategory;
  scope: CapabilityScope;
  safety: CapabilitySafety;
  summary: string;
  supportedActions: readonly string[];
  restrictions: readonly string[];
  authoritativeRoute: string;
  coverage: readonly string[];
  resolve: (context: CapabilityResolutionContext, detail: boolean) => Promise<CapabilityFacts>;
}

export type ResolvedCapability = Omit<CapabilityDefinition, "resolve" | "safety" | "restrictions"> & CapabilityFacts & {
  restrictions: readonly string[];
};
