import type { ToolContext } from "eve/tools";
import { completeConnectionRecovery } from "./connection-recovery-store.ts";
import { connectionRecoveryAdvice } from "./connection-recovery-policy.ts";
import {
  connectionWaitAuthKey,
  connectionWaitAuthorization,
  openConnectionWait,
  readConnectionWait,
  resolveConnectionWait,
  type ConnectionWait
} from "./connection-waits.ts";
import { connectionDisplayName as displayName } from "./connection-display-name.ts";
import { eveInternalHost } from "./eve-internal-connection.ts";
import { memberId, withHumanOrgScope } from "./org.ts";

/**
 * Card statuses that wait on the person before the task can continue. An
 * OAuth app result is not one: it tells the model to check other routes
 * first, and may hand it the browser, so the model must read it.
 */
const PARKING_STATUSES = new Set(["sign_in", "needs_key"]);

/**
 * Whether a connect result is a card only the person can finish. A saved
 * account offered for reauthorization reads "connected", but its card waits
 * on Reauthorize (or Connect, for an account whose sign-in never finished),
 * so it waits like a sign-in. An ordinary saved account needs nobody.
 */
function needsPerson(result: ConnectResult): boolean {
  if (typeof result.status !== "string") return false;
  if (PARKING_STATUSES.has(result.status)) return true;
  return result.status === "connected" && result.reauthorize === true;
}

type ConnectResult = Record<string, unknown>;

/**
 * Parks only where a person is looking at the console card and this
 * deployment can wake the call again. Slack keeps its link-and-reply flow,
 * unattended runs never reach a connect card, and a deployment with no
 * internal route keeps the earlier behavior rather than waiting on nothing.
 */
function parkingAvailable(ctx: ToolContext): boolean {
  const current = ctx.session.auth.current;
  return eveInternalHost() !== null
    && current?.authenticator === "clerk"
    && current.principalType === "user"
    && typeof ctx.session.id === "string" && ctx.session.id.length > 0
    && typeof ctx.callId === "string" && ctx.callId.length > 0;
}


function provider(ctx: ToolContext, row: ConnectionWait) {
  const card = row.card as { status?: unknown; url?: unknown };
  return connectionWaitAuthorization({
    waitId: row.waitId,
    service: row.service,
    displayName: displayName(row.service),
    ...(card.status === "sign_in" && typeof card.url === "string" ? { challengeUrl: card.url } : {}),
    scoped: work => withHumanOrgScope(ctx, caller => work(caller.orgId)),
    read: () => withHumanOrgScope(ctx, caller => readConnectionWait(caller.orgId, row.sessionId, row.callId))
  });
}

/**
 * Throws eve's sign-in signal while the wait is open, which parks this call.
 * Returns once the wait finished; a failed wait throws the failure the model reads.
 */
async function awaitConnection(ctx: ToolContext, row: ConnectionWait): Promise<void> {
  await ctx.getToken(provider(ctx, row), {
    authKey: connectionWaitAuthKey(row.callId),
    displayName: displayName(row.service)
  });
}

/**
 * Whether the account saved is the one the card named. A card that names no
 * account (a new sign-in or key) is satisfied by any account. A card for one
 * account (Reauthorize) matches by the account id the completion reports, or
 * else by provider label; with neither, it is not known, so it is not assumed.
 */
function savedIsCardAccount(card: Record<string, unknown>, row: ConnectionWait, requestedAccountId?: string): boolean {
  const cardAccountId = typeof card.accountId === "string" ? card.accountId : requestedAccountId;
  if (cardAccountId === undefined) return card.reauthorize !== true;
  if (row.accountId !== null) return row.accountId === cardAccountId;
  const cardLabel = typeof card.accountLabel === "string" ? card.accountLabel : undefined;
  return cardLabel !== undefined && row.account !== null && row.account === cardLabel;
}

/** The result a finished wait returns in place of its card, recorded once. */
async function finish(ctx: ToolContext, row: ConnectionWait, requestedAccountId?: string): Promise<ConnectResult> {
  const card = row.card as Record<string, unknown>;
  // Any verified completion for this member and service (and scope, when
  // known) finishes the wait, so the account saved may not be the one the card
  // named: a different account connected from Plugins, say.
  const sameAccount = savedIsCardAccount(card, row, requestedAccountId);
  // The saved account's own id when the completion named it; else the card's,
  // when it is that account (a reauthorized account is not new, so the card
  // finds it after a reload).
  const cardAccountId = typeof card.accountId === "string" ? card.accountId : requestedAccountId;
  const accountId = row.accountId ?? (sameAccount ? cardAccountId : undefined);
  const result: ConnectResult = {
    ok: true,
    status: "connected",
    service: row.service,
    ...(row.account ? { account: row.account } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(sameAccount && (card.scope === "workspace" || card.scope === "personal") ? { scope: card.scope } : {}),
    ...(Array.isArray(card.previousAccounts) ? { previousAccounts: card.previousAccounts } : {}),
    ...(card.links !== undefined ? { links: card.links } : {}),
    connectedDuringThisCall: true,
    instruction: `The person finished connecting ${displayName(row.service)} on the connection card while this call waited. Continue the original task now without asking them to confirm. A saved account does not prove provider access: verify with the real operation before claiming it works.${sameAccount ? "" : " This call cannot confirm that the account saved is the one this card named, so check which account and scope were saved before using or describing it."}`,
    readiness: "account_saved",
    recovery: connectionRecoveryAdvice("account_saved")
  };
  await withHumanOrgScope(ctx, async caller => {
    await resolveConnectionWait(caller.orgId, row.waitId, result);
    await completeConnectionRecovery({ orgId: caller.orgId, memberId: memberId(caller), sessionId: row.sessionId }, row.service);
  });
  return result;
}

/**
 * The first thing a connect call does: when eve re-runs a call that parked,
 * finish it from its wait instead of starting another connection.
 */
export async function resumeParkedConnection(ctx: ToolContext, requestedAccountId?: string): Promise<ConnectResult | undefined> {
  if (!parkingAvailable(ctx)) return undefined;
  const row = await withHumanOrgScope(ctx, caller => readConnectionWait(caller.orgId, ctx.session.id, ctx.callId));
  if (row === null) return undefined;
  if (row.status === "resolved" && row.result !== null) return row.result;
  await awaitConnection(ctx, row);
  return finish(ctx, await finishedRow(ctx, row), requestedAccountId);
}

/**
 * The last thing a connect call does: a card that needs the person parks the
 * call on it. Any other result, or a session with nobody at the console,
 * returns unchanged.
 */
export async function parkConnectionCall(ctx: ToolContext, result: ConnectResult, requestedAccountId?: string): Promise<ConnectResult> {
  if (!parkingAvailable(ctx) || result.ok !== true || !needsPerson(result) || result.purpose === "messaging"
    || typeof result.service !== "string" || result.service.length === 0) return result;
  const service = result.service;
  const row = await withHumanOrgScope(ctx, caller => openConnectionWait({
    orgId: caller.orgId,
    memberId: memberId(caller),
    sessionId: ctx.session.id,
    callId: ctx.callId,
    service,
    card: result
  }));
  await awaitConnection(ctx, row);
  return finish(ctx, await finishedRow(ctx, row), requestedAccountId);
}

/**
 * The wait as it stands once the call stops waiting. The row read before
 * waiting predates the completion, so it lacks the saved account.
 */
async function finishedRow(ctx: ToolContext, row: ConnectionWait): Promise<ConnectionWait> {
  return await withHumanOrgScope(ctx, caller => readConnectionWait(caller.orgId, row.sessionId, row.callId)) ?? row;
}
