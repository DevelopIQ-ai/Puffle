import crypto from "node:crypto";
import {
  createUserModelConnectionAttempt,
  getCurrentUserModelAccountAttempt,
  getUserModelConnection,
  isModelAccountKey,
  listUserModelAccounts,
  newModelAccountKey,
  resolveUserModelAccount,
  firstServingModelAccount,
  invalidateUserModelConnection,
  listUserModelConnectionRevocations,
  cancelUserModelConnectionAttempt,
  removeUserModelApiKey,
  saveUserModelApiKey,
  updateUserModelConnectionHealth,
  BYOK_PROVIDERS,
  CODEX_MODEL_CHOICE,
  DEFAULT_PUFFLE_MODEL,
  PERSONAL_CODEX_MODELS,
  defaultPersonalCodexModelChoice,
  isByokProvider,
  isPersonalCodexModelChoice,
  type ByokProvider,
  type PuffleModelChoice,
} from "@puffle/memory";
import { codexConnectionIsActive } from "../../../../agent/lib/codex-link";
import { readPersonalCodexUsage, type PersonalCodexUsage } from "../../../../agent/lib/codex-usage";
import { controlPlaneModelSecretStoreFor } from "../../../../agent/lib/codex-secret-store";
import {
  memberModelChoice,
  memberModelSelection,
  memberModelSelectionForUpdate,
  setMemberCodexConnectionChoice,
  setMemberModelChoice
} from "./console";
import { dispatchCodexLoginSchedule, dispatchCodexRevocationSchedule } from "./eve-dev-schedule";
import type { OrgMember } from "./organization";
import { revalidatingCache } from "./revalidating-cache";
import { SavedModelChoiceUnavailableError } from "../../../../agent/lib/model-choice";
import { localCodexDevEnabled } from "../../../../agent/lib/codex-link";

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const PERSONAL_CODEX_MODEL_OPTIONS = PERSONAL_CODEX_MODELS.filter(({ id }) => id !== CODEX_MODEL_CHOICE).map(({ id, label }) => ({ id, label }));

export { localCodexDevEnabled };

/** Projects the same persisted personal choice that local routing will serve. */
export function localCodexDevAccount(choice: PuffleModelChoice | null): ModelAccount | null {
  if (!localCodexDevEnabled()) return null;
  const selectedModel = isPersonalCodexModelChoice(choice) && choice !== CODEX_MODEL_CHOICE
    ? choice
    : defaultPersonalCodexModelChoice();
  return {
    status: "active",
    planType: "local",
    serviceTier: "linked_codex",
    connectedAt: new Date().toISOString(),
    lastErrorCode: null,
    pendingRevocationToken: null,
    pendingLoginId: null,
    selectedModel,
    selectionErrorCode: null,
    modelOptions: PERSONAL_CODEX_MODEL_OPTIONS,
    selectedConnectionPrincipalId: null,
    selectedConnectionAccount: null,
    connections: []
  };
}

export class ModelAccountError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

export interface ModelAccountConnectStart {
  loginId: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type ModelAccountStatus =
  | "unlinked" | "pending" | "active" | "replacing"
  | "reauthentication_required" | "rate_limited" | "revoking"
  | "disconnected" | "cancelled" | "timed_out"
  | "temporarily_unavailable" | "cleanup_failed" | "failed";

export interface ModelAccount {
  status: ModelAccountStatus;
  planType: string | null;
  serviceTier: "managed_pattystack" | "linked_codex";
  connectedAt: string | null;
  lastErrorCode: string | null;
  pendingRevocationToken: string | null;
  pendingLoginId: string | null;
  userCode?: string | null;
  verificationUri?: string | null;
  expiresAt?: string | null;
  selectedModel: string | null;
  selectionErrorCode: "selected_model_unavailable" | null;
  modelOptions: Array<{ id: string; label: string }>;
  selectedConnectionPrincipalId: string | null;
  /** Which of that person's Codex accounts is selected, when they have more than one. */
  selectedConnectionAccount: string | null;
  /** The member's own Codex account this status describes. */
  currentAccount?: string | null;
  /** The account the latest sign-in attempt is for, which may be a new one. */
  pendingAccount?: string | null;
  selectedConnectionState?: "available" | "rate_limited" | "unavailable" | null;
  connections: ModelAccountConnection[];
}

export interface ModelAccountConnection {
  principalId: string;
  /** The account key, so one person's several Codex accounts stay distinct. */
  account: string;
  /** The ChatGPT email the account signed in as, when known. */
  label: string | null;
  name: string;
  you: boolean;
  planType: string | null;
  selected: boolean;
  available: boolean;
  usageAvailable: boolean;
  /** The account needs a new sign-in, which is not the same as a usage limit. */
  reauthenticationRequired?: boolean;
  limits: Array<{ label: string; remainingPercent: number; resetsAt: string | null }>;
}

async function reconcileCodexUsageStatus(
  connection: NonNullable<Awaited<ReturnType<typeof getUserModelConnection>>>,
  available: boolean | null
): Promise<void> {
  const status = available === false && connection.status === "active"
    ? "rate_limited"
    : available === true && connection.status === "rate_limited"
      ? "active"
      : null;
  if (status === null) return;
  await updateUserModelConnectionHealth({
    principalId: connection.principalId,
    provider: connection.provider,
    expectedGeneration: connection.generation,
    status,
    lastErrorCode: status === "rate_limited" ? "rate_limited" : null
  }).catch(() => undefined);
}

type ModelConnection = NonNullable<Awaited<ReturnType<typeof getUserModelConnection>>>;

/**
 * The usage limits shown beside each connected account, kept per process so
 * the Models page does not wait on ChatGPT's usage endpoint for every read.
 * The key names one credential generation, so a reconnected account is read
 * again; selecting an account still reads its usage live. Only a live answer
 * may move the account between active and rate limited, so the status is
 * reconciled here, against the row as it stands now, and never from a held
 * answer; a failed read shows no usage rather than an old one.
 */
const displayedUsage = revalidatingCache<PersonalCodexUsage>(async (key) => {
  const [provider, principalId, generation, locator] = JSON.parse(key) as [ModelConnection["provider"], string, number, string];
  const usage = await readPersonalCodexUsage({ principalId, generation, locator }, { store: controlPlaneModelSecretStoreFor(provider) });
  const current = await getUserModelConnection(principalId, provider);
  if (current !== null && current.generation === generation) await reconcileCodexUsageStatus(current, usage.available);
  return usage;
}, { freshMs: 30_000, staleMs: 300_000, limit: 1_000, staleOnError: false });

function displayedUsageFor(connection: ModelConnection): Promise<PersonalCodexUsage> {
  return displayedUsage.get(JSON.stringify([connection.provider, connection.principalId, connection.generation, connection.secretLocator]));
}

async function codexConnectionCanBeSelected(
  connection: Awaited<ReturnType<typeof getUserModelConnection>>
): Promise<boolean> {
  if (connection === null || connection.secretLocator === null) return false;
  if (!codexConnectionIsActive(connection) && connection.status !== "rate_limited") return false;
  try {
    const usage = await readPersonalCodexUsage({
      principalId: connection.principalId,
      generation: connection.generation,
      locator: connection.secretLocator
    }, { store: controlPlaneModelSecretStoreFor(connection.provider) });
    await reconcileCodexUsageStatus(connection, usage.available);
    return usage.available ?? codexConnectionIsActive(connection);
  } catch {
    return codexConnectionIsActive(connection);
  }
}

/** orgId proves current membership at the route boundary. Ownership is user-global. */
export async function startModelAccountConnect(
  _orgId: string,
  principalId: string,
  origin: string,
  sessionToken?: string,
  addAccount = false
): Promise<ModelAccountConnectStart> {
  if (localCodexDevEnabled()) throw new ModelAccountError("local_codex_account", 409);
  const current = await getUserModelConnection(principalId, "codex");
  const firstAccountTaken = current?.status === "active" || current?.status === "replacing";
  if (firstAccountTaken && !addAccount) {
    throw new ModelAccountError("model_account_already_connected", 409);
  }
  // Another account gets its own key, so signing in never replaces the first,
  // even when the first is limited or needs a new sign-in.
  const firstAccountHeld = firstAccountTaken || (addAccount && (
    Boolean(current?.secretLocator) || current?.status === "rate_limited" || current?.status === "reauthentication_required"
  ));
  return createAttempt(principalId, firstAccountHeld ? newModelAccountKey("codex") : "codex", origin, sessionToken);
}

function requireCodexAccountKey(account: unknown): string {
  if (account === undefined || account === null) return "codex";
  if (!isModelAccountKey("codex", account)) throw new ModelAccountError("model_account_not_found", 404);
  return account;
}

export async function reconnectModelAccount(
  _orgId: string,
  principalId: string,
  origin: string,
  sessionToken?: string,
  account?: unknown
): Promise<ModelAccountConnectStart> {
  if (localCodexDevEnabled()) throw new ModelAccountError("local_codex_account", 409);
  const key = requireCodexAccountKey(account);
  const current = await getUserModelConnection(principalId, key);
  if (current?.status === "revoking") {
    throw new ModelAccountError("model_account_disconnect_pending", 409);
  }
  return createAttempt(principalId, key, origin, sessionToken);
}

async function createAttempt(principalId: string, provider: string, origin: string, sessionToken?: string): Promise<ModelAccountConnectStart> {
  // The login worker runs one ceremony per person, so an earlier sign-in for
  // another account would hold that slot and this one would never get a code.
  const running = await getCurrentUserModelAccountAttempt(principalId, "codex");
  if (running !== null && running.provider !== provider && ["pending", "running"].includes(running.status)) {
    await cancelUserModelConnectionAttempt({ principalId, provider: running.provider, attemptId: running.attemptId });
  }
  const attempt = await createUserModelConnectionAttempt({
    attemptId: crypto.randomUUID(),
    principalId,
    provider,
    expiresAt: new Date(Date.now() + ATTEMPT_TTL_MS)
  });
  const login = {
    loginId: attempt.attemptId,
    deviceCode: "",
    userCode: attempt.userCode ?? "",
    verificationUri: attempt.challengeUrl ?? "",
    expiresIn: Math.max(0, Math.ceil((attempt.expiresAt.getTime() - Date.now()) / 1000)),
    interval: 2
  };
  await dispatchCodexLoginSchedule(origin, sessionToken);
  return login;
}

export async function cancelModelAccountConnect(orgId: string, principalId: string): Promise<ModelAccount> {
  const attempt = await getCurrentUserModelAccountAttempt(principalId, "codex");
  await cancelUserModelConnectionAttempt({ principalId, provider: attempt?.provider ?? "codex" });
  return getModelAccount(orgId, principalId);
}

export async function disconnectModelAccount(
  _orgId: string,
  principalId: string,
  origin: string,
  sessionToken?: string,
  account?: unknown
): Promise<void> {
  if (localCodexDevEnabled()) throw new ModelAccountError("local_codex_account", 409);
  await invalidateUserModelConnection({ principalId, provider: requireCodexAccountKey(account), reasonCode: "user_disconnect" });
  await dispatchCodexRevocationSchedule(origin, sessionToken);
}

export async function getModelAccount(orgId: string, principalId: string): Promise<ModelAccount> {
  const localAccount = localCodexDevAccount(null);
  if (localAccount !== null) {
    try {
      return localCodexDevAccount(await memberModelChoice(orgId, principalId))!;
    } catch (cause) {
      if (!(cause instanceof SavedModelChoiceUnavailableError)) throw cause;
      return { ...localAccount, selectedModel: null, selectionErrorCode: "selected_model_unavailable" };
    }
  }
  const [attempt, revocations] = await Promise.all([
    getCurrentUserModelAccountAttempt(principalId, "codex"),
    listUserModelConnectionRevocations(principalId)
  ]);
  let selection = { model: null as PuffleModelChoice | null, connectionPrincipalId: null as string | null, codexAccount: null as string | null };
  let selectionErrorCode: ModelAccount["selectionErrorCode"] = null;
  try {
    selection = await memberModelSelection(orgId, principalId);
  } catch (cause) {
    if (!(cause instanceof SavedModelChoiceUnavailableError)) throw cause;
    selectionErrorCode = "selected_model_unavailable";
    selection.connectionPrincipalId = cause.connectionPrincipalId;
  }
  const ownSelected = selection.connectionPrincipalId === null || selection.connectionPrincipalId === principalId;
  const connection = ownSelected
    ? await resolveUserModelAccount(principalId, "codex", selection.codexAccount)
    : await firstServingModelAccount(principalId, "codex");
  const choice = selection.model;
  const selectedConnectionPrincipalId = selection.connectionPrincipalId ?? (
    selectionErrorCode === null && (isPersonalCodexModelChoice(choice) || choice === null && (
      connection?.status === "active" || connection?.status === "replacing" || connection?.status === "rate_limited"
    )) ? principalId : null
  );
  const codexRevocations = revocations.filter((row) => isModelAccountKey("codex", row.provider));
  const failedCleanup = codexRevocations.find((row) => row.status === "failed");
  const pendingCleanup = codexRevocations.find((row) => row.status === "pending" || row.status === "running");
  let status = (connection?.status ?? "unlinked") as ModelAccountStatus;
  if (failedCleanup && status === "revoking") status = "cleanup_failed";
  const loginRunning = attempt !== null && ["pending", "running"].includes(attempt.status);
  // Adding another account leaves this one serving, like a reconnect does.
  if (loginRunning && (status === "active" || status === "rate_limited")) status = "replacing";
  return {
    status,
    planType: connection?.planType ?? null,
    serviceTier: isPersonalCodexModelChoice(choice) || status === "active" || status === "replacing"
      ? "linked_codex"
      : "managed_pattystack",
    connectedAt: connection?.status === "active" ? connection.updatedAt.toISOString() : null,
    lastErrorCode: failedCleanup?.lastErrorCode ?? attempt?.lastErrorCode ?? connection?.lastErrorCode ?? null,
    pendingRevocationToken: failedCleanup?.revocationId ?? pendingCleanup?.revocationId ?? null,
    pendingLoginId: loginRunning ? attempt.attemptId : null,
    userCode: attempt?.userCode ?? null,
    verificationUri: attempt?.challengeUrl ?? null,
    expiresAt: attempt?.expiresAt.toISOString() ?? null,
    selectedModel: selectionErrorCode === null
      ? isPersonalCodexModelChoice(choice) && choice !== CODEX_MODEL_CHOICE
        ? choice
        : defaultPersonalCodexModelChoice()
      : null,
    selectionErrorCode,
    modelOptions: PERSONAL_CODEX_MODEL_OPTIONS,
    selectedConnectionPrincipalId,
    currentAccount: connection?.provider ?? null,
    pendingAccount: attempt?.provider ?? null,
    selectedConnectionAccount: selectedConnectionPrincipalId === principalId
      ? connection?.provider ?? null
      : selection.codexAccount,
    selectedConnectionState: selectedConnectionPrincipalId === principalId
      ? connectionState(connection)
      : null,
    connections: []
  };
}

function connectionState(
  connection: Awaited<ReturnType<typeof getUserModelConnection>>
): NonNullable<ModelAccount["selectedConnectionState"]> {
  if (codexConnectionIsActive(connection)) return "available";
  if (connection?.status === "rate_limited") return "rate_limited";
  return "unavailable";
}

/** Adds only the selected shared connection's state after current membership has been verified. */
export async function withSelectedOrganizationConnectionState(
  account: ModelAccount,
  principalId: string,
  members: OrgMember[]
): Promise<ModelAccount> {
  const selectedPrincipalId = account.selectedConnectionPrincipalId;
  if (selectedPrincipalId === null || selectedPrincipalId === principalId) return account;
  if (!members.some((member) => member.userId === selectedPrincipalId)) {
    return { ...account, selectedConnectionState: "unavailable" };
  }
  const connection = await resolveUserModelAccount(selectedPrincipalId, "codex", account.selectedConnectionAccount);
  return { ...account, selectedConnectionAccount: connection?.provider ?? null, selectedConnectionState: connectionState(connection) };
}

/** Adds the connected accounts belonging to current, verified organization members. */
export async function getOrganizationModelAccount(
  orgId: string,
  principalId: string,
  members: OrgMember[]
): Promise<ModelAccount> {
  const account = await getModelAccount(orgId, principalId);
  if (localCodexDevEnabled()) {
    return {
      ...account,
      selectedConnectionPrincipalId: principalId,
      selectedConnectionAccount: "codex",
      connections: [{
        principalId,
        account: "codex",
        label: null,
        name: members.find((member) => member.userId === principalId)?.name ?? "You",
        you: true,
        planType: "local",
        selected: true,
        available: true,
        usageAvailable: false,
        limits: []
      }]
    };
  }

  const selectedMember = members.find((member) => member.userId === account.selectedConnectionPrincipalId);
  const selectedAccount = selectedMember === undefined
    ? null
    : (await resolveUserModelAccount(selectedMember.userId, "codex", account.selectedConnectionAccount))?.provider ?? null;
  const connected = (await Promise.all(members.map(async (member) =>
    (await listUserModelAccounts(member.userId, "codex")).map((connection) => ({ member, connection }))
  ))).flat().filter(({ member, connection }) =>
    // The member's own expired accounts stay listed so each can be reconnected or removed.
    (member.you && connection.status === "reauthentication_required") || (Boolean(connection.secretLocator) &&
    (connection.status === "active" || connection.status === "replacing" || connection.status === "rate_limited"))
  );
  const isSelected = (memberId: string, accountKey: string) =>
    account.selectedConnectionPrincipalId === memberId && selectedAccount === accountKey;

  const connections = await Promise.all(connected.map(async ({ member, connection }) => {
    if (connection.status === "reauthentication_required") {
      return {
        principalId: member.userId,
        account: connection.provider,
        label: connection.accountLabel,
        name: member.name,
        you: member.you,
        planType: connection.planType,
        selected: isSelected(member.userId, connection.provider),
        available: false,
        usageAvailable: false,
        reauthenticationRequired: true,
        limits: []
      };
    }
    try {
      const usage = await displayedUsageFor(connection);
      return {
        principalId: member.userId,
        account: connection.provider,
        label: connection.accountLabel,
        name: member.name,
        you: member.you,
        planType: connection!.planType,
        selected: isSelected(member.userId, connection.provider),
        available: usage.available ?? codexConnectionIsActive(connection),
        usageAvailable: true,
        limits: usage.limits
      };
    } catch {
      return {
        principalId: member.userId,
        account: connection.provider,
        label: connection.accountLabel,
        name: member.name,
        you: member.you,
        planType: connection!.planType,
        selected: isSelected(member.userId, connection.provider),
        available: codexConnectionIsActive(connection),
        usageAvailable: false,
        limits: []
      };
    }
  }));

  const selected = connections.find((connection) => connection.selected);
  return {
    ...account,
    selectedConnectionAccount: selectedAccount,
    selectedConnectionState: selected === undefined
      ? account.selectedConnectionPrincipalId === null ? null : "unavailable"
      : selected.available ? "available" : selected.reauthenticationRequired ? "unavailable" : "rate_limited",
    connections
  };
}

export async function selectPersonalCodexModel(
  orgId: string,
  principalId: string,
  model: string,
  members: OrgMember[]
): Promise<ModelAccount> {
  if (!isPersonalCodexModelChoice(model)) throw new ModelAccountError("unsupported_codex_model", 400);
  if (localCodexDevEnabled()) {
    await setMemberModelChoice(orgId, principalId, model);
    return getModelAccount(orgId, principalId);
  }
  const selection = await memberModelSelectionForUpdate(orgId, principalId);
  const connectionPrincipalId = selection.connectionPrincipalId ?? principalId;
  if (connectionPrincipalId !== principalId && !members.some((member) => member.userId === connectionPrincipalId)) {
    throw new ModelAccountError("connection_member_not_found", 404);
  }
  const connection = await resolveUserModelAccount(connectionPrincipalId, "codex", selection.codexAccount);
  if (!codexConnectionIsActive(connection)) {
    throw new ModelAccountError("model_account_not_connected", 409);
  }
  await setMemberCodexConnectionChoice(orgId, principalId, model, connectionPrincipalId, connection!.provider);
  return getModelAccount(orgId, principalId);
}

/** Manually selects one current organization member's active Codex connection. */
export async function useOrganizationCodexConnection(
  orgId: string,
  principalId: string,
  connectionPrincipalId: string,
  account?: unknown
): Promise<ModelAccount> {
  const connection = account === undefined || account === null
    ? await firstServingModelAccount(connectionPrincipalId, "codex")
    : await getUserModelConnection(connectionPrincipalId, requireCodexAccountKey(account));
  if (!await codexConnectionCanBeSelected(connection)) {
    throw new ModelAccountError("model_account_not_connected", 409);
  }
  const selection = await memberModelSelectionForUpdate(orgId, principalId);
  const model = isPersonalCodexModelChoice(selection.model)
    ? selection.model
    : defaultPersonalCodexModelChoice();
  await setMemberCodexConnectionChoice(orgId, principalId, model, connectionPrincipalId, connection!.provider);
  return getModelAccount(orgId, principalId);
}

export const refreshModelAccount = getModelAccount;

/** What the Models pane can say about a stored provider key: never the key itself. */
export interface ModelProviderKey {
  provider: ByokProvider;
  /** A sealed credential exists and the connection is serving it. */
  configured: boolean;
  status: ModelAccountStatus;
  connectedAt: string | null;
  lastErrorCode: string | null;
}

const BYOK_PROVIDER_LABELS: Record<ByokProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter"
};

function providerKeyStatus(connection: Awaited<ReturnType<typeof getUserModelConnection>>, provider: ByokProvider): ModelProviderKey {
  return {
    provider,
    configured: connection?.status === "active" && connection.secretLocator !== null,
    status: (connection?.status ?? "unlinked") as ModelAccountStatus,
    connectedAt: connection?.status === "active" ? connection.updatedAt.toISOString() : null,
    lastErrorCode: connection?.lastErrorCode ?? null
  };
}

export async function listModelProviderKeys(principalId: string): Promise<ModelProviderKey[]> {
  return Promise.all(
    BYOK_PROVIDERS.map(async (provider) =>
      providerKeyStatus(await getUserModelConnection(principalId, provider), provider)
    )
  );
}

export async function getModelProviderKey(principalId: string, provider: ByokProvider): Promise<ModelProviderKey> {
  return providerKeyStatus(await getUserModelConnection(principalId, provider), provider);
}

const KEY_VERIFY_TIMEOUT_MS = 10_000;

/**
 * Asks the provider whether this key works before storing it. Only the
 * provider's verdict is kept or returned; the key itself is sealed and is
 * never echoed back.
 */
async function verifyProviderApiKey(provider: ByokProvider, apiKey: string): Promise<void> {
  const request: { url: string; headers: Record<string, string> } = provider === "openai"
    ? { url: "https://api.openai.com/v1/models", headers: { authorization: `Bearer ${apiKey}` } }
    : provider === "openrouter"
      ? { url: "https://openrouter.ai/api/v1/auth/key", headers: { authorization: `Bearer ${apiKey}` } }
      : {
          url: "https://api.anthropic.com/v1/models",
          headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
        };
  let result: Response;
  try {
    result = await fetch(request.url, { headers: request.headers, signal: AbortSignal.timeout(KEY_VERIFY_TIMEOUT_MS) });
    await result.arrayBuffer().catch(() => undefined);
  } catch {
    throw new ModelAccountError("provider_unreachable", 502);
  }
  if (result.ok) return;
  if (result.status === 401 || result.status === 403) throw new ModelAccountError("invalid_api_key", 400);
  if (result.status === 429) return; // rate-limited is still an answer that the key is real
  throw new ModelAccountError("provider_unreachable", 502);
}

/**
 * Stores a member's own provider key. orgId is already proven at the route
 * boundary; the credential record is keyed only by the verified principal,
 * matching the user-global model-connection exception.
 */
export async function saveModelProviderKey(
  _orgId: string,
  principalId: string,
  provider: string,
  apiKey: string
): Promise<ModelProviderKey> {
  if (!isByokProvider(provider)) throw new ModelAccountError("unsupported_provider", 400);
  const key = apiKey.trim();
  if (key.length === 0 || key.length > 512 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new ModelAccountError("invalid_api_key", 400);
  }
  await verifyProviderApiKey(provider, key);
  // The sealed column holds a base64 payload; the store decodes it on read.
  const connection = await saveUserModelApiKey({
    principalId,
    provider,
    credential: Buffer.from(key, "utf8").toString("base64"),
    accountLabel: `${BYOK_PROVIDER_LABELS[provider]} API key`
  });
  return providerKeyStatus(connection, provider);
}

/** Removes a member's stored provider key. Their saved model choice is left alone. */
export async function removeModelProviderKey(
  _orgId: string,
  principalId: string,
  provider: string
): Promise<ModelProviderKey> {
  if (!isByokProvider(provider)) throw new ModelAccountError("unsupported_provider", 400);
  await removeUserModelApiKey({ principalId, provider, reasonCode: "member_removed_key" });
  return getModelProviderKey(principalId, provider);
}

/** This changes only the current org preference. It never touches the global credential. */
export async function switchToManagedModelAccount(orgId: string, principalId: string): Promise<ModelAccount> {
  await setMemberModelChoice(orgId, principalId, DEFAULT_PUFFLE_MODEL);
  return getModelAccount(orgId, principalId);
}
