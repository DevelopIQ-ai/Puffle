import * as memory from "@puffle/memory";
import { checkClaudeSubscriptionToken, validateClaudeSubscriptionToken, type ClaudeSubscriptionUsage } from "../../../../agent/lib/claude-subscription-model";
import { memberModelSelectionForUpdate, setMemberClaudeAccountChoice } from "./console";

const {
  getUserModelConnection, isModelAccountKey, listUserModelAccounts, newModelAccountKey, resolveUserModelAccount,
  prepareUserModelCredential, recordUserModelUsage, saveUserModelCredential, removeUserModelApiKey
} = memory;

const MAX_LABEL_LENGTH = 60;

export class ClaudeAccountChangedError extends Error {
  readonly code = "claude_connection_changed";
  constructor() { super("claude_connection_changed"); this.name = "ClaudeAccountChangedError"; }
}

export class ClaudeAccountNotFoundError extends Error {
  readonly code = "claude_account_not_found";
  constructor() { super("claude_account_not_found"); this.name = "ClaudeAccountNotFoundError"; }
}

type Connection = NonNullable<Awaited<ReturnType<typeof getUserModelConnection>>>;

function project(connection: Connection | null) {
  const configured = connection?.status === "active" && connection.secretLocator !== null;
  return {
    configured,
    status: connection?.status ?? "disconnected",
    connectedAt: connection?.secretLocator ? connection.updatedAt.toISOString() : null,
    lastErrorCode: connection?.lastErrorCode ?? null,
    usage: connection?.secretLocator ? connection.usage : null
  };
}

function requireClaudeAccountKey(account: unknown): string {
  if (account === undefined || account === null) return "claude";
  if (!isModelAccountKey("claude", account)) throw new ClaudeAccountNotFoundError();
  return account;
}

async function selectedClaudeAccount(orgId: string, principalId: string): Promise<string | null> {
  return (await memberModelSelectionForUpdate(orgId, principalId)).claudeAccount;
}

/**
 * The account Claude models use for this member in this organization, plus
 * every Claude account they have connected. Accounts are user-global; which
 * one is in use is saved per organization.
 */
export async function getClaudeAccount(orgId: string, principalId: string) {
  const [selected, accounts] = await Promise.all([
    selectedClaudeAccount(orgId, principalId),
    listUserModelAccounts(principalId, "claude")
  ]);
  const current = await resolveUserModelAccount(principalId, "claude", selected);
  return {
    ...project(current),
    account: current?.provider ?? null,
    accounts: accounts
      .filter((connection) => connection.secretLocator !== null)
      .map((connection) => ({
        account: connection.provider,
        label: connection.accountLabel,
        ...project(connection),
        selected: connection.provider === current?.provider
      }))
  };
}

/**
 * Connects a Claude subscription token. With `addAccount` it is saved beside
 * the accounts already connected; otherwise it replaces the named account (or
 * the first one).
 */
export async function connectClaudeAccount(
  orgId: string,
  principalId: string,
  value: string,
  options: { addAccount?: boolean; account?: unknown; label?: unknown } = {}
) {
  const token = validateClaudeSubscriptionToken(value);
  let provider = requireClaudeAccountKey(options.account);
  if (options.addAccount === true) {
    const first = await getUserModelConnection(principalId, "claude");
    provider = first?.secretLocator ? newModelAccountKey("claude") : "claude";
  }
  const label = typeof options.label === "string" && options.label.trim().length > 0
    ? options.label.trim().slice(0, MAX_LABEL_LENGTH)
    : undefined;
  const generation = await prepareUserModelCredential({ principalId, provider });
  let usage: ClaudeSubscriptionUsage | null = null;
  await checkClaudeSubscriptionToken(token, { onUsage: (reported) => { usage = reported; } });
  const bytes = Buffer.from(token, "utf8");
  let savedGeneration: number;
  try {
    savedGeneration = (await saveUserModelCredential({
      principalId, provider, credential: bytes.toString("base64"), expectedGeneration: generation,
      ...(label === undefined ? {} : { accountLabel: label })
    })).generation;
  } catch (cause) {
    // The token was fine: another tab replaced or disconnected the connection
    // while it was being verified, which is a conflict, not a verification failure.
    if ((cause as { code?: unknown } | null)?.code === "model_credential_changed") throw new ClaudeAccountChangedError();
    throw cause;
  } finally { bytes.fill(0); }
  // The check was a real request, so its limits are the account's current ones.
  if (usage !== null) {
    await recordUserModelUsage({ principalId, provider, expectedGeneration: savedGeneration, usage }).catch(() => undefined);
  }
  // A newly added account is what the person meant to use next.
  if (options.addAccount === true) await setMemberClaudeAccountChoice(orgId, principalId, provider);
  return getClaudeAccount(orgId, principalId);
}

export async function selectClaudeAccount(orgId: string, principalId: string, account: unknown) {
  const provider = requireClaudeAccountKey(account);
  const connection = await getUserModelConnection(principalId, provider);
  if (connection === null || connection.secretLocator === null) throw new ClaudeAccountNotFoundError();
  await setMemberClaudeAccountChoice(orgId, principalId, provider);
  return getClaudeAccount(orgId, principalId);
}

export async function disconnectClaudeAccount(orgId: string, principalId: string, account?: unknown) {
  await removeUserModelApiKey({ principalId, provider: requireClaudeAccountKey(account), reasonCode: "member_disconnected" });
  return getClaudeAccount(orgId, principalId);
}
