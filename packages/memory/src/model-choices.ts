import { PUFFLE_MODEL_CATALOG, type PuffleModelCatalogEntry } from "./model-catalog.generated";

export type BillingAmount = bigint;


/**
 * Every model this deployment serves, named the way the AI gateway names it:
 * `<lab>/<model>`. The catalog is generated from the gateway's own model list
 * by `scripts/refresh-model-catalog.mjs`, so the served models and the prices
 * they are billed at come from one place that is not typed by hand.
 */
export type ApprovedPuffleModel = (typeof PUFFLE_MODEL_CATALOG)[number]["id"];
export const APPROVED_PUFFLE_MODELS: readonly ApprovedPuffleModel[] = PUFFLE_MODEL_CATALOG.map((entry) => entry.id);

export const EVALUATION_MODEL_CATALOG = [{
  id: "openai/gpt-6-luna",
  contextWindow: 1_050_000,
  maxOutputTokens: 128_000,
  reference: {
    inputPerMillion: "0.2",
    cachedInputPerMillion: "0.02",
    outputPerMillion: "0.75"
  }
}] as const;

/** Retired model identifiers are retained only for historical billing compatibility. */
const LEGACY_EVALUATION_MODEL_CATALOG = [{
  id: "typesafe-ai/jev",
  contextWindow: 32_000,
  maxOutputTokens: 0,
  reference: {
    inputPerMillion: "0.042",
    cachedInputPerMillion: "0",
    outputPerMillion: "0"
  }
}] as const;

export const EVALUATION_BILLING_MODEL_CATALOG = [...EVALUATION_MODEL_CATALOG, ...LEGACY_EVALUATION_MODEL_CATALOG] as const;

export type EvaluationModel = (typeof EVALUATION_BILLING_MODEL_CATALOG)[number]["id"];
export type BilledModel = ApprovedPuffleModel | EvaluationModel;

const CATALOG_BY_ID = new Map<string, PuffleModelCatalogEntry>(PUFFLE_MODEL_CATALOG.map((entry) => [entry.id, entry]));

/**
 * The model a session runs on when nobody chose one. It lives beside the
 * catalog rather than in the runtime so the console can offer the same default
 * it will actually get without importing the model plane.
 */
export const DEFAULT_PUFFLE_MODEL: ApprovedPuffleModel = "openai/gpt-5.4-mini";

/** Whether a value names a model this deployment will serve. */
export function isApprovedPuffleModel(value: unknown): value is ApprovedPuffleModel {
  return typeof value === "string" && CATALOG_BY_ID.has(value);
}

/** What the picker shows for a served model, or undefined for anything else. */
export function puffleModelCatalogEntry(model: string): PuffleModelCatalogEntry | undefined {
  return CATALOG_BY_ID.get(model);
}

/**
 * A managed model the picker may newly offer: served and carrying a lane.
 * Catalog entries without a tier stay approved so saved choices and internal
 * callers keep resolving, but nothing new may select them.
 */
export function isOfferedPuffleModel(value: unknown): value is ApprovedPuffleModel {
  const normalized = normalizePuffleModel(value);
  return normalized !== undefined && CATALOG_BY_ID.get(normalized)?.tier !== undefined;
}

/**
 * Whether a served model is staff-only: the picker shows it and a choice may
 * newly save it only for a member with internal access, and the model plane
 * refuses it for anyone else.
 */
export function isInternalPuffleModel(value: unknown): value is ApprovedPuffleModel {
  const normalized = normalizePuffleModel(value);
  return normalized !== undefined && CATALOG_BY_ID.get(normalized)?.internal === true;
}

/**
 * Retired served ids that a saved choice may still name, resolving to the
 * model that took the slot so a stored selection survives a catalog swap.
 */
const SUPERSEDED_PUFFLE_MODELS: ReadonlyMap<string, ApprovedPuffleModel> = new Map([
  ["zai/glm-5.3-flash", DEFAULT_PUFFLE_MODEL],
  ["deepseek/deepseek-v4.1-flash", DEFAULT_PUFFLE_MODEL],
  ["alibaba/qwen3.7-flash", DEFAULT_PUFFLE_MODEL],
  ["venice/venice-uncensored", "venice/qwen-3-6-plus"],
  ["venice/olafangensan-glm-4.7-flash-heretic", "venice/qwen-3-6-plus"]
]);

/**
 * Accepts the unqualified openai ids chosen before the catalog carried the
 * lab's name, so a choice stored then still resolves to the same model.
 */
export function normalizePuffleModel(value: unknown): ApprovedPuffleModel | undefined {
  if (typeof value !== "string") return undefined;
  if (isApprovedPuffleModel(value)) return value;
  const superseded = SUPERSEDED_PUFFLE_MODELS.get(value);
  if (superseded !== undefined && isApprovedPuffleModel(superseded)) return superseded;
  const qualified = `openai/${value}`;
  return isApprovedPuffleModel(qualified) ? qualified : undefined;
}

/**
 * A member's own Codex subscription, which is not one of the models Puffle
 * serves: it names the route their turn takes rather than a model in the
 * catalog, and it exists as a choice only while their Codex account is linked.
 */
export const CODEX_MODEL_CHOICE = "codex";

// The Codex subscription route serves a smaller window than the API catalog's
// figures for the same models; eve assumes 200k for ChatGPT-routed models when
// none is declared, and that is the number the subscription actually serves.
export const PERSONAL_CODEX_MODELS = [
  { id: "codex", modelId: "gpt-6.1-sol", label: "Automatic (recommended)", contextWindow: 200_000 },
  { id: "codex:gpt-6-astra", modelId: "gpt-6-astra", label: "GPT-6 Astra", contextWindow: 200_000 },
  { id: "codex:gpt-6.1-sol", modelId: "gpt-6.1-sol", label: "GPT-6.1 Sol", contextWindow: 200_000 },
  { id: "codex:gpt-6-sol", modelId: "gpt-6-sol", label: "GPT-6 Sol", contextWindow: 200_000 },
  { id: "codex:gpt-6-luna", modelId: "gpt-6-luna", label: "GPT-6 Luna", contextWindow: 200_000 }
] as const;

export type PersonalCodexModelChoice = (typeof PERSONAL_CODEX_MODELS)[number]["id"];

export function defaultPersonalCodexModelChoice(): PersonalCodexModelChoice {
  const automatic = PERSONAL_CODEX_MODELS.find((entry) => entry.id === CODEX_MODEL_CHOICE);
  const visible = PERSONAL_CODEX_MODELS.find(
    (entry) => entry.id !== CODEX_MODEL_CHOICE && entry.modelId === automatic?.modelId
  );
  if (!visible) throw new Error("the automatic Codex model must have a visible matching choice");
  return visible.id;
}

export function isPersonalCodexModelChoice(value: unknown): value is PersonalCodexModelChoice {
  return typeof value === "string" && PERSONAL_CODEX_MODELS.some((entry) => entry.id === value);
}

export function personalCodexModelId(choice: PersonalCodexModelChoice): string {
  return PERSONAL_CODEX_MODELS.find((entry) => entry.id === choice)!.modelId;
}

export function personalCodexContextWindow(choice: PersonalCodexModelChoice): number {
  return PERSONAL_CODEX_MODELS.find((entry) => entry.id === choice)!.contextWindow;
}

/**
 * A member's own OpenAI, Anthropic, or OpenRouter API key, billed to their
 * provider account rather than to Puffle's catalog or subscription. A choice
 * id names the provider and the model on it, and it exists as a choice only
 * while that member has a stored key for the provider.
 */
export const BYOK_PROVIDERS = ["openai", "anthropic", "openrouter"] as const;

export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

export const PERSONAL_BYOK_MODELS = [
  { id: "byok:openai", provider: "openai", modelId: "gpt-5.6-sol", label: "Automatic (recommended)", contextWindow: 272_000 },
  { id: "byok:openai:gpt-6-astra", provider: "openai", modelId: "gpt-6-astra", label: "GPT-6 Astra", contextWindow: 272_000 },
  { id: "byok:openai:gpt-5.6-sol", provider: "openai", modelId: "gpt-5.6-sol", label: "GPT-5.6 Sol", contextWindow: 272_000 },
  { id: "byok:openai:gpt-5.6-terra", provider: "openai", modelId: "gpt-5.6-terra", label: "GPT-5.6 Terra", contextWindow: 272_000 },
  { id: "byok:openai:gpt-5.6-luna", provider: "openai", modelId: "gpt-5.6-luna", label: "GPT-5.6 Luna", contextWindow: 272_000 },
  { id: "byok:openai:gpt-5.5", provider: "openai", modelId: "gpt-5.5", label: "GPT-5.5", contextWindow: 272_000 },
  { id: "byok:openai:gpt-5.4", provider: "openai", modelId: "gpt-5.4", label: "GPT-5.4", contextWindow: 272_000 },
  { id: "byok:anthropic", provider: "anthropic", modelId: "claude-sonnet-4-5", label: "Automatic (recommended)", contextWindow: 200_000 },
  { id: "byok:anthropic:claude-opus-4-5", provider: "anthropic", modelId: "claude-opus-4-5", label: "Claude Opus 4.5", contextWindow: 200_000 },
  { id: "byok:anthropic:claude-sonnet-4-5", provider: "anthropic", modelId: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", contextWindow: 200_000 },
  { id: "byok:anthropic:claude-haiku-4-5", provider: "anthropic", modelId: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindow: 200_000 },
  { id: "byok:openrouter", provider: "openrouter", modelId: "openrouter/auto", label: "Automatic (recommended)", contextWindow: 2_000_000 },
  { id: "byok:openrouter:openrouter/auto", provider: "openrouter", modelId: "openrouter/auto", label: "Auto Router", contextWindow: 2_000_000 },
  { id: "byok:openrouter:anthropic/claude-opus-5.5", provider: "openrouter", modelId: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", contextWindow: 1_000_000 },
  { id: "byok:openrouter:anthropic/claude-sonnet-5.5", provider: "openrouter", modelId: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", contextWindow: 1_000_000 },
  { id: "byok:openrouter:openai/gpt-6.1-sol", provider: "openrouter", modelId: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", contextWindow: 1_050_000 },
  { id: "byok:openrouter:openai/gpt-6-astra", provider: "openrouter", modelId: "openai/gpt-6-astra", label: "GPT-6 Astra", contextWindow: 1_050_000 },
  { id: "byok:openrouter:google/gemini-3.1-pro-preview", provider: "openrouter", modelId: "google/gemini-3.1-pro-preview", label: "Gemini 3.1 Pro", contextWindow: 1_048_576 },
  { id: "byok:openrouter:deepseek/deepseek-v4.1-flash", provider: "openrouter", modelId: "deepseek/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", contextWindow: 1_048_576 },
  { id: "byok:openrouter:x-ai/grok-4.7", provider: "openrouter", modelId: "x-ai/grok-4.7", label: "Grok 4.7", contextWindow: 500_000 },
  { id: "byok:openrouter:moonshotai/kimi-k3", provider: "openrouter", modelId: "moonshotai/kimi-k3", label: "Kimi K3", contextWindow: 1_048_576 },
  { id: "byok:openrouter:z-ai/glm-5.3", provider: "openrouter", modelId: "z-ai/glm-5.3", label: "GLM 5.3", contextWindow: 1_048_576 }
] as const;

export type ByokModelChoice = (typeof PERSONAL_BYOK_MODELS)[number]["id"];

export function isByokProvider(value: unknown): value is ByokProvider {
  return typeof value === "string" && (BYOK_PROVIDERS as readonly string[]).includes(value);
}

export function isByokModelChoice(value: unknown): value is ByokModelChoice {
  return typeof value === "string" && PERSONAL_BYOK_MODELS.some((entry) => entry.id === value);
}

export function byokModelEntry(choice: ByokModelChoice): (typeof PERSONAL_BYOK_MODELS)[number] {
  return PERSONAL_BYOK_MODELS.find((entry) => entry.id === choice)!;
}

export function byokModelProvider(choice: ByokModelChoice): ByokProvider {
  return byokModelEntry(choice).provider;
}

export function byokModelId(choice: ByokModelChoice): string {
  return byokModelEntry(choice).modelId;
}

export function byokModelChoicesFor(provider: ByokProvider): readonly (typeof PERSONAL_BYOK_MODELS)[number][] {
  return PERSONAL_BYOK_MODELS.filter((entry) => entry.provider === provider);
}

export function defaultByokModelChoice(provider: ByokProvider): ByokModelChoice {
  const automatic = PERSONAL_BYOK_MODELS.find((entry) => entry.id === `byok:${provider}`);
  const visible = PERSONAL_BYOK_MODELS.find(
    (entry) => entry.id !== `byok:${provider}` && entry.provider === provider && entry.modelId === automatic?.modelId
  );
  if (!visible) throw new Error(`the automatic ${provider} model must have a visible matching choice`);
  return visible.id;
}

/**
 * How hard a personal Codex model thinks on a turn. Only the member's own
 * subscription takes it: the managed lanes are priced per token and the
 * gateway decides their effort. Null in storage means the model's own default.
 */
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value);
}

/**
 * What a member can pick: their own Codex account, a model served by their own
 * OpenAI, Anthropic, or OpenRouter key, or a model Puffle serves.
 */
export const CLAUDE_MODEL_CHOICE = "claude";

/**
 * Models a personal Claude subscription runs, by exact model id rather than the
 * SDK's aliases, so the label always names the model that runs.
 * `reasoning` marks the ones that take a reasoning effort; Haiku does not.
 */
export const PERSONAL_CLAUDE_MODELS = [
  { id: CLAUDE_MODEL_CHOICE, modelId: "claude-sonnet-5", label: "Automatic (recommended)", contextWindow: 200_000, reasoning: true },
  { id: "claude:fable", modelId: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 200_000, reasoning: true },
  { id: "claude:opus", modelId: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 200_000, reasoning: true },
  { id: "claude:sonnet", modelId: "claude-sonnet-5", label: "Claude Sonnet 5", contextWindow: 200_000, reasoning: true },
  { id: "claude:haiku", modelId: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindow: 200_000, reasoning: false }
] as const;

export type PersonalClaudeModelChoice = (typeof PERSONAL_CLAUDE_MODELS)[number]["id"];

export function isPersonalClaudeModelChoice(value: unknown): value is PersonalClaudeModelChoice {
  return PERSONAL_CLAUDE_MODELS.some((entry) => entry.id === value);
}

export function personalClaudeModelEntry(choice: PersonalClaudeModelChoice) {
  return PERSONAL_CLAUDE_MODELS.find((entry) => entry.id === choice)!;
}

/** Whether this Claude choice takes a reasoning effort. */
export function personalClaudeModelReasons(choice: PersonalClaudeModelChoice): boolean {
  return personalClaudeModelEntry(choice).reasoning;
}

export type PuffleModelChoice = ApprovedPuffleModel | PersonalCodexModelChoice | PersonalClaudeModelChoice | ByokModelChoice;

export function isPuffleModelChoice(value: unknown): value is PuffleModelChoice {
  return isPersonalCodexModelChoice(value) || isPersonalClaudeModelChoice(value) || isByokModelChoice(value) || isApprovedPuffleModel(value);
}

/** A stored or requested choice, with legacy model ids resolved. */
export function normalizePuffleModelChoice(value: unknown): PuffleModelChoice | undefined {
  return isPersonalCodexModelChoice(value) || isPersonalClaudeModelChoice(value) || isByokModelChoice(value) ? value : normalizePuffleModel(value);
}
