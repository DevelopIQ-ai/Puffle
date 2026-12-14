import {
  BYOK_PROVIDERS,
  CODEX_MODEL_CHOICE,
  DEFAULT_PUFFLE_MODEL,
  PERSONAL_BYOK_MODELS,
  PUFFLE_MODEL_CATALOG,
  PERSONAL_CODEX_MODELS,
  defaultByokModelChoice,
  defaultPersonalCodexModelChoice,
  getUserModelConnection,
  verifiedEmailInternalAccess,
  isByokModelChoice,
  isPuffleModelChoice,
  isPersonalCodexModelChoice,
  isPersonalClaudeModelChoice,
  personalClaudeModelEntry,
  isReasoningEffort,
  normalizePuffleModel,
  normalizePuffleModelChoice,
  byokModelProvider,
  query,
  scopedRead,
  isModelAccountKey,
  type ByokProvider,
  type PuffleModelCatalogEntry,
  type PuffleModelChoice,
  type ReasoningEffort
} from "@puffle/memory";
import { orgIdForClerk } from "./org-id.ts";

export interface ModelSettings {
  /** The model id, as the picker names it, or `codex` for a linked account. */
  id: string;
  label: string;
  providerLabel: string;
  /** What the model can read at once, or null when the account decides it. */
  contextWindow: number | null;
  /** Why this is the model: someone chose it, or nobody has. */
  source: "member choice" | "workspace default" | "linked codex account" | "linked claude account" | "member api key" | "mock model";
}

export class SavedModelChoiceUnavailableError extends Error {
  constructor(
    readonly connectionPrincipalId: string | null = null,
    readonly codexAccount: string | null = null,
    readonly claudeAccount: string | null = null
  ) {
    super("saved model is no longer available");
    this.name = "SavedModelChoiceUnavailableError";
  }
}

const BYOK_PROVIDER_LABELS: Record<ByokProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter"
};

/** Projects the effective model exactly as the runtime picker resolves it. */
export function describeModel(input: {
  chosen: string | null;
  codexLinked: boolean;
  mock: boolean;
  /** Providers this member currently has an active stored API key for. */
  byokProviders?: readonly ByokProvider[];
}): ModelSettings {
  const chosen = isPuffleModelChoice(input.chosen)
    ? input.chosen
    : input.codexLinked
      ? CODEX_MODEL_CHOICE
      : DEFAULT_PUFFLE_MODEL;
  const byokConnected = isByokModelChoice(chosen)
    && (input.byokProviders ?? []).includes(byokModelProvider(chosen));
  const id = byokConnected && chosen === `byok:${byokModelProvider(chosen)}`
    ? defaultByokModelChoice(byokModelProvider(chosen))
    : input.codexLinked && chosen === CODEX_MODEL_CHOICE
      ? defaultPersonalCodexModelChoice()
      : chosen;
  const linked = input.codexLinked && isPersonalCodexModelChoice(id);
  if (input.mock && !linked && !isPersonalClaudeModelChoice(id) && !isByokModelChoice(id)) {
    return {
      id: "mock",
      label: "the mock model, which echoes instead of thinking",
      providerLabel: "Puffle",
      contextWindow: null,
      source: "mock model"
    };
  }
  if (isPersonalClaudeModelChoice(id)) {
    const personal = personalClaudeModelEntry(id);
    return { id, label: personal.label, providerLabel: "Anthropic", contextWindow: personal.contextWindow, source: "linked claude account" };
  }
  if (isPersonalCodexModelChoice(id)) {
    const personal = PERSONAL_CODEX_MODELS.find((entry) => entry.id === id)!;
    return {
      id,
      label: personal.label,
      providerLabel: "OpenAI",
      contextWindow: personal.contextWindow,
      source: "linked codex account"
    };
  }
  if (isByokModelChoice(id)) {
    const personal = PERSONAL_BYOK_MODELS.find((entry) => entry.id === id)!;
    return {
      id,
      label: personal.label,
      providerLabel: BYOK_PROVIDER_LABELS[personal.provider],
      contextWindow: personal.contextWindow,
      source: "member api key"
    };
  }
  const entry = PUFFLE_MODEL_CATALOG.find((candidate) => candidate.id === id);
  return {
    id,
    label: entry?.label ?? id,
    providerLabel: entry?.providerLabel ?? "unknown",
    contextWindow: entry?.contextWindow ?? null,
    source: id === input.chosen ? "member choice" : "workspace default"
  };
}

/**
 * The model a member picked in the console. The choice is theirs rather than
 * the workspace's, and it is state like any other: it lives in the org's own
 * database, keyed by org and by the member, and the model plane reads it here
 * instead of trusting a model name that arrived with a request.
 *
 * A stored choice that is no longer offered is an explicit error. Retiring a
 * model must not cause Puffle to substitute another model without the member
 * choosing it.
 * `codex` is a choice too, and it is the member's own subscription rather than
 * a model Puffle serves, so whether it can still be honoured is decided by
 * whether their Codex account is linked, not here.
 */
export async function memberModelChoice(orgId: string, principalId: string): Promise<PuffleModelChoice | null> {
  return (await memberModelSelection(orgId, principalId)).model;
}

export interface MemberModelSelection {
  model: PuffleModelChoice | null;
  /** The selected Codex account, independent of the current chat model. */
  connectionPrincipalId: string | null;
  /** Which of the connection owner's Codex accounts, or null for their first. */
  codexAccount: string | null;
  /** Which of this member's own Claude accounts, or null for their first. */
  claudeAccount: string | null;
  /** How hard their personal Codex model thinks, or null for its own default. */
  reasoningEffort: ReasoningEffort | null;
}

export async function memberModelSelection(orgId: string, principalId: string): Promise<MemberModelSelection> {
  const rows = await scopedRead(`memberModelSelection:${orgId}:${principalId}`, () => query<{ model: string; connection_principal_id: string | null; codex_account: string | null; claude_account: string | null; reasoning_effort: string | null }>(
    "SELECT model, connection_principal_id, codex_account, claude_account, reasoning_effort FROM member_model_choices WHERE org_id = $1 AND principal_id = $2",
    [orgId, principalId]
  ), { source: "tenant", tables: ["member_model_choices"], freshMs: 60_000 });
  const stored = rows[0]?.model;
  if (stored === undefined) return { model: null, connectionPrincipalId: null, codexAccount: null, claudeAccount: null, reasoningEffort: null };
  const model = normalizePuffleModelChoice(stored);
  if (model === undefined) {
    throw new SavedModelChoiceUnavailableError(
      rows[0]?.connection_principal_id ?? null,
      rows[0]?.codex_account ?? null,
      rows[0]?.claude_account ?? null
    );
  }
  const effort = rows[0]?.reasoning_effort;
  return {
    model,
    connectionPrincipalId: rows[0]?.connection_principal_id ?? null,
    codexAccount: rows[0]?.codex_account ?? null,
    claudeAccount: rows[0]?.claude_account ?? null,
    reasoningEffort: isReasoningEffort(effort) ? effort : null
  };
}

/** Only explicit picker writes may recover from a retired model. Runtime reads stay strict. */
export async function memberModelSelectionForUpdate(orgId: string, principalId: string): Promise<MemberModelSelection> {
  try {
    return await memberModelSelection(orgId, principalId);
  } catch (cause) {
    if (!(cause instanceof SavedModelChoiceUnavailableError)) throw cause;
    return { model: null, connectionPrincipalId: cause.connectionPrincipalId, codexAccount: cause.codexAccount, claudeAccount: cause.claudeAccount, reasoningEffort: null };
  }
}

export async function setMemberModelChoice(orgId: string, principalId: string, model: string): Promise<PuffleModelChoice> {
  const choice = normalizePuffleModelChoice(model);
  // A managed model without a picker lane is internal-only: choices saved
  // before it left the picker still resolve, but it cannot be newly selected.
  const managed = choice === undefined ? undefined : normalizePuffleModel(choice);
  const entry = managed === undefined ? undefined
    : (PUFFLE_MODEL_CATALOG as readonly PuffleModelCatalogEntry[]).find((candidate) => candidate.id === managed);
  const lane = entry?.tier;
  // A staff-only model is the one internal entry a member may newly select,
  // and only while their verified staff email still grants internal access.
  if (entry?.internal === true && !await verifiedEmailInternalAccess(principalId)) {
    throw new Error("that model is not available");
  }
  if (choice === undefined || (managed !== undefined && lane === undefined && entry?.internal !== true)) {
    throw new Error("that model is not available");
  }
  await query(
    `INSERT INTO member_model_choices (org_id, principal_id, model, connection_principal_id, updated_at)
     VALUES ($1, $2, $3, NULL, now())
     ON CONFLICT (org_id, principal_id) DO UPDATE
     SET model = excluded.model, updated_at = now()`,
    [orgId, principalId, choice]
  );
  return choice;
}

/** Saves the Codex account this member manually selected in this organization. */
export async function setMemberCodexConnectionChoice(
  orgId: string,
  principalId: string,
  model: string,
  connectionPrincipalId: string,
  codexAccount: string | null = null
): Promise<PuffleModelChoice> {
  const choice = normalizePuffleModelChoice(model);
  if (!isPersonalCodexModelChoice(choice)) throw new Error("that Codex model is not available");
  if (connectionPrincipalId.length === 0 || connectionPrincipalId.length > 256) {
    throw new Error("that Codex connection owner is not available");
  }
  if (codexAccount !== null && !isModelAccountKey("codex", codexAccount)) {
    throw new Error("that Codex account is not available");
  }
  await query(
    `INSERT INTO member_model_choices (org_id, principal_id, model, connection_principal_id, codex_account, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, principal_id) DO UPDATE
     SET model = excluded.model, connection_principal_id = excluded.connection_principal_id,
         codex_account = excluded.codex_account, updated_at = now()`,
    [orgId, principalId, choice, connectionPrincipalId, codexAccount]
  );
  return choice;
}

/** Saves which of this member's own Claude accounts their Claude models use in this organization. */
export async function setMemberClaudeAccountChoice(
  orgId: string,
  principalId: string,
  claudeAccount: string | null
): Promise<void> {
  if (claudeAccount !== null && !isModelAccountKey("claude", claudeAccount)) {
    throw new Error("that Claude account is not available");
  }
  const current = await memberModelSelectionForUpdate(orgId, principalId);
  if (current.model === null && claudeAccount === null) return;
  // Without a saved pick, keep the model the member is effectively on so
  // choosing a Claude account never silently selects Codex.
  const model = current.model ?? ((await (await import("./codex-link.ts")).codexLinkState(orgId, principalId)).userConnectionExists
    ? CODEX_MODEL_CHOICE
    : DEFAULT_PUFFLE_MODEL);
  await query(
    `INSERT INTO member_model_choices (org_id, principal_id, model, connection_principal_id, claude_account, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, principal_id) DO UPDATE
     SET claude_account = excluded.claude_account, updated_at = now()`,
    [orgId, principalId, model, current.connectionPrincipalId, claudeAccount]
  );
}

/**
 * Saves how hard this member's personal Codex model thinks. The row may not
 * exist yet when the member has never picked a model, so the effort is saved
 * under the choice they are effectively running on; a later model pick keeps it.
 */
export async function setMemberReasoningEffort(
  orgId: string,
  principalId: string,
  effort: ReasoningEffort | null,
  current: Pick<MemberModelSelection, "model" | "connectionPrincipalId">
): Promise<ReasoningEffort | null> {
  if (effort !== null && !isReasoningEffort(effort)) throw new Error("that reasoning effort is not available");
  const model = current.model ?? CODEX_MODEL_CHOICE;
  await query(
    `INSERT INTO member_model_choices (org_id, principal_id, model, connection_principal_id, reasoning_effort, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, principal_id) DO UPDATE
     SET reasoning_effort = excluded.reasoning_effort, updated_at = now()`,
    [orgId, principalId, model, current.connectionPrincipalId, effort]
  );
  return effort;
}

/**
 * The providers this member currently has a live stored API key for. A stored
 * key counts only while its connection is active and still points at a secret.
 */
export async function memberByokProviders(principalId: string, providers: readonly ByokProvider[] = BYOK_PROVIDERS): Promise<ByokProvider[]> {
  const connections = await Promise.all(
    providers.map((provider) => getUserModelConnection(principalId, provider))
  );
  return providers.filter((_, index) => {
    const connection = connections[index];
    return connection !== null && connection !== undefined
      && connection.status === "active" && connection.secretLocator !== null;
  });
}

/**
 * The model used by service principals such as automations.
 *
 * If someone has set a dedicated `service` model, that is used. Otherwise a
 * workspace whose id is the deterministic hash of the one member's clerk user
 * id inherits that member's model, which only remains true of workspaces created
 * before organizations became the only workspace. In any other case, including
 * every organization workspace, the runtime falls back to the global default,
 * because a preference-row count cannot tell how many members an organization
 * has.
 */
export async function automationModelChoice(orgId: string): Promise<PuffleModelChoice | null> {
  const rows = await query<{ principal_id: string; model: string }>(
    "SELECT principal_id, model FROM member_model_choices WHERE org_id = $1",
    [orgId]
  );
  const serviceRow = rows.find((row) => row.principal_id === "service");
  if (serviceRow) {
    const choice = normalizePuffleModel(serviceRow.model);
    if (choice === undefined) throw new SavedModelChoiceUnavailableError();
    return choice;
  }

  const memberRows = rows.filter((row) => row.principal_id !== "service");
  if (memberRows.length === 1) {
    const { principal_id, model } = memberRows[0]!;
    if (orgId === await orgIdForClerk(principal_id)) {
      const choice = normalizePuffleModelChoice(model);
      if (choice === undefined) throw new SavedModelChoiceUnavailableError();
      return choice;
    }
  }
  return null;
}
