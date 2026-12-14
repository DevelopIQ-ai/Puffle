import { gatewayAuthEnabled } from "./gateway-auth.ts";
export { gatewayAuthEnabled, gatewayPrincipalForRequest } from "./gateway-auth.ts";
import {
  findTranscriptRecoveryCapability,
  getTenant,
  getConsoleChatGoal,
  getConsoleChatGoalDispatch,
  getConsoleChatGoalDraftStart,
  pauseConsoleChatGoalForOwnerMessage,
  redeemConsoleChatGoalDispatch,
  sessionOwnerIdentity,
  sessionSharedWith,
  automationRunSessionVisibleTo,
  withTenantDatabase,
  type ConsoleChatGoal,
  type ConsoleChatGoalDispatch,
  type ConsoleChatGoalDraftStart,
  type TranscriptRecoveryCapabilityGrant
} from "@puffle/memory";
import { createHash } from "node:crypto";
import { accountDirectoryConfigured, accountMembershipPage } from "./account-directory.ts";
import type { AuthFn } from "eve/channels/auth";
import { memberSelectedCodexIsLinked } from "./codex-link.ts";
import { userClaudeIsLinked } from "./claude-link.ts";
import {
  goalDispatchMarker,
  parseGoalDispatchMarker
} from "./goal-dispatch-marker.ts";
import { goalModeModelEligibility } from "./goal-mode-eligibility.ts";
import { goalModeEnabled } from "./goal-mode-flag.ts";
import { logGoalOperationalEvent, logGoalOperationalFailure, type GoalOperationalFields } from "./goal-observability.ts";
import { activeAcceptedGoalTurnVersionIsCurrent } from "./goal-turn-version.ts";
import { memberByokProviders, memberModelChoice } from "./model-choice.ts";
import { canManageWorkspaceConfig, memberId } from "./org.ts";
import { orgIdForClerk } from "./org-id.ts";
import { authProvider } from "./auth-provider.ts";

const SESSION_OWNER_RETRY_DELAYS_MS = [50, 150, 350];
const CONSOLE_DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface RuntimePrincipal {
  attributes: Readonly<Record<string, string | readonly string[]>>;
  authenticator: string;
  principalId: string;
  principalType: string;
}

export interface GoalOwnerMessageFenceDependencies {
  getTenant(orgId: string): Promise<{ postgresUrl: string } | null>;
  withTenantDatabase<T>(postgresUrl: string, work: () => Promise<T>): Promise<T>;
  pauseGoal(input: {
    orgId: string;
    sessionId: string;
    ownerClerkUserId: string;
    ownerClerkOrganizationId: string;
  }): Promise<ConsoleChatGoal | null>;
}

const goalOwnerMessageFenceDependencies: GoalOwnerMessageFenceDependencies = {
  getTenant,
  withTenantDatabase,
  pauseGoal: pauseConsoleChatGoalForOwnerMessage
};

function principalStringAttribute(principal: RuntimePrincipal, name: string): string | null {
  const value = principal.attributes[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * The exact session message route, or null for every control and HITL response.
 * Eve accepts a message or inputResponses, never both. Treating malformed and
 * mixed payloads as non-messages leaves Eve to reject them without widening the
 * ordinary-message fence.
 */
export async function ordinaryOwnerMessageSessionId(request: Request): Promise<string | null> {
  if (request.method !== "POST") return null;
  const sessionId = addressedSessionId(request);
  if (sessionId === null || new URL(request.url).pathname !== `/eve/v1/session/${encodeURIComponent(sessionId)}`) return null;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (!Object.hasOwn(input, "message") || Object.hasOwn(input, "inputResponses")) return null;
  return input.message === undefined ? null : sessionId;
}

/**
 * Runs before Clerk authentication returns to Eve. It trusts only the verified
 * principal and route, and a persistence failure rejects admission rather than
 * allowing owner input to race an active automatic continuation.
 */
export async function pauseGoalBeforeOrdinaryOwnerMessage(
  request: Request,
  principal: RuntimePrincipal,
  dependencies: GoalOwnerMessageFenceDependencies = goalOwnerMessageFenceDependencies
): Promise<boolean> {
  if (principal.authenticator !== "clerk") return false;
  const sessionId = await ordinaryOwnerMessageSessionId(request);
  if (sessionId === null) return false;
  const orgId = principalStringAttribute(principal, "orgId");
  const ownerClerkUserId = principalStringAttribute(principal, "clerkUserId");
  const ownerClerkOrganizationId = principalStringAttribute(principal, "clerkOrganizationId");
  if (orgId === null || ownerClerkUserId === null || ownerClerkOrganizationId === null) {
    throw new Error("verified Clerk owner attributes are required for an ordinary message");
  }
  let tenant: { postgresUrl: string } | null;
  try {
    tenant = await dependencies.getTenant(orgId);
  } catch {
    return false;
  }
  if (tenant === null) return false;
  await dependencies.withTenantDatabase(tenant.postgresUrl, () => dependencies.pauseGoal({
    orgId,
    sessionId,
    ownerClerkUserId,
    ownerClerkOrganizationId
  }));
  return true;
}

const GOAL_DISPATCH_HEADERS = [
  "x-puffle-goal-dispatch-id",
  "x-puffle-goal-reservation-token",
  "x-puffle-goal-claim-token",
  "x-puffle-goal-session-id",
  "x-puffle-goal-session-generation",
  "x-puffle-goal-state-version",
  "x-puffle-goal-goal-state-version"
] as const;

export class GoalDispatchAuthError extends Error {
  constructor(message = "goal dispatch authorization was refused") {
    super(message);
    this.name = "GoalDispatchAuthError";
  }
}

/** An invalid browser Goal bootstrap is refused before Eve creates a session. */
export class GoalStartAuthError extends Error {
  constructor(message = "goal start authorization was refused") {
    super(message);
    this.name = "GoalStartAuthError";
  }
}

export interface GoalDispatchAuthDependencies {
  goalModeEnabled(): boolean;
  getTenant(orgId: string): Promise<{ postgresUrl: string } | null>;
  withTenantDatabase<T>(postgresUrl: string, work: () => Promise<T>): Promise<T>;
  getDispatch(orgId: string, dispatchId: string): Promise<ConsoleChatGoalDispatch | null>;
  getGoal(orgId: string, goalId: string): Promise<ConsoleChatGoal | null>;
  redeemDispatch(input: {
    orgId: string;
    dispatchId: string;
    expectedStateVersion: number;
    expectedSessionId: string;
    expectedSessionGeneration: number;
    expectedGoalStateVersion: number;
    claimToken: string;
    reservationToken: string;
  }): Promise<ConsoleChatGoalDispatch | null>;
  getCurrentMembership(orgId: string, owner: { clerkUserId: string; clerkOrganizationId: string }): Promise<GoalDispatchMembership | null>;
  memberModelChoice(orgId: string, clerkUserId: string): Promise<string | null>;
  userCodexIsLinked(clerkUserId: string, member: { orgId: string; clerkOrganizationId: string }): Promise<boolean>;
  userClaudeIsLinked(clerkUserId: string): Promise<boolean>;
  memberByokProviders: typeof memberByokProviders;
}

export interface GoalDispatchMembership {
  clerkOrganizationId: string;
}

export interface GoalStartAuthDependencies {
  goalModeEnabled(): boolean;
  getTenant(orgId: string): Promise<{ postgresUrl: string } | null>;
  withTenantDatabase<T>(postgresUrl: string, work: () => Promise<T>): Promise<T>;
  getGoalDraftStart(input: {
    orgId: string;
    draftKey: string;
    ownerClerkUserId: string;
  }): Promise<ConsoleChatGoalDraftStart | null>;
  getCurrentMembership(orgId: string, owner: { clerkUserId: string; clerkOrganizationId: string }): Promise<GoalDispatchMembership | null>;
  memberModelChoice(orgId: string, clerkUserId: string): Promise<string | null>;
  userCodexIsLinked(clerkUserId: string, member: { orgId: string; clerkOrganizationId: string }): Promise<boolean>;
  userClaudeIsLinked(clerkUserId: string): Promise<boolean>;
  memberByokProviders: typeof memberByokProviders;
}

export async function currentGoalDispatchMembership(
  orgId: string,
  owner: { clerkUserId: string; clerkOrganizationId: string }
): Promise<GoalDispatchMembership | null> {
  if (authProvider() === "selfhost") {
    if (await orgIdForClerk(owner.clerkOrganizationId) !== orgId) return null;
    const { selfhostMember } = await import("@puffle/memory");
    return await selfhostMember(owner.clerkOrganizationId, owner.clerkUserId) === null ? null
      : { clerkOrganizationId: owner.clerkOrganizationId };
  }
  if (!accountDirectoryConfigured() || await orgIdForClerk(owner.clerkOrganizationId) !== orgId) return null;
  for (let offset = 0; ; offset += 100) {
    const page = await accountMembershipPage(owner.clerkUserId, offset);
    const membership = page.data.find((candidate) => candidate.organization.id === owner.clerkOrganizationId);
    if (membership) {
      return {
        clerkOrganizationId: membership.organization.id
      };
    }
    if (page.data.length < 100) return null;
  }
}

const goalDispatchAuthDependencies: GoalDispatchAuthDependencies = {
  goalModeEnabled,
  getTenant,
  withTenantDatabase,
  getDispatch: getConsoleChatGoalDispatch,
  getGoal: getConsoleChatGoal,
  redeemDispatch: redeemConsoleChatGoalDispatch,
  getCurrentMembership: currentGoalDispatchMembership,
  memberModelChoice,
  userCodexIsLinked: memberSelectedCodexIsLinked,
  userClaudeIsLinked,
  memberByokProviders
};

const goalStartAuthDependencies: GoalStartAuthDependencies = {
  goalModeEnabled,
  getTenant,
  withTenantDatabase,
  getGoalDraftStart: getConsoleChatGoalDraftStart,
  getCurrentMembership: currentGoalDispatchMembership,
  memberModelChoice,
  userCodexIsLinked: memberSelectedCodexIsLinked,
  userClaudeIsLinked,
  memberByokProviders
};

function goalDispatchAttempt(request: Request): boolean {
  return GOAL_DISPATCH_HEADERS.some((header) => request.headers.has(header));
}

function goalDispatchHeader(request: Request, name: string): string {
  const value = request.headers.get(name);
  if (!value || value.length > 500 || /[\0\r\n]/.test(value)) throw new GoalDispatchAuthError();
  return value;
}

function goalDispatchVersion(request: Request, name: string): number {
  const value = goalDispatchHeader(request, name);
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new GoalDispatchAuthError();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new GoalDispatchAuthError();
  return parsed;
}

function goalPrincipalAttribute(principal: RuntimePrincipal, name: string): string | null {
  const value = principal.attributes[name];
  return typeof value === "string" && value.length > 0 && value.length <= 500 ? value : null;
}

function goalPrincipalVersion(principal: RuntimePrincipal, name: string): number | null {
  const value = goalPrincipalAttribute(principal, name);
  if (value === null || !/^(0|[1-9]\d*)$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

async function goalDispatchMessage(request: Request, dispatch: ConsoleChatGoalDispatch): Promise<void> {
  if (request.headers.get("content-type") !== "application/json") throw new GoalDispatchAuthError();
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    throw new GoalDispatchAuthError();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GoalDispatchAuthError();
  const message = body as Record<string, unknown>;
  const keys = Object.keys(message);
  if (keys.length !== 2 || !keys.includes("message") || !keys.includes("turnPolicy") || typeof message.message !== "string" || message.turnPolicy !== "queue") {
    throw new GoalDispatchAuthError();
  }
  if (dispatch.kind === "kickoff") {
    if (dispatch.expectedMessageDigest === null || createHash("sha256").update(message.message).digest("hex") !== dispatch.expectedMessageDigest) {
      throw new GoalDispatchAuthError();
    }
    return;
  }
  if (parseGoalDispatchMarker(message.message) !== dispatch.dispatchId || message.message !== goalDispatchMarker(dispatch.dispatchId)) throw new GoalDispatchAuthError();
}

function goalStartAttempt(request: Request): boolean {
  return request.headers.has("x-puffle-goal-start-draft-key");
}

function goalStartDraftKey(request: Request): string {
  const draftKey = request.headers.get("x-puffle-draft-key");
  const goalDraftKey = request.headers.get("x-puffle-goal-start-draft-key");
  if (draftKey === null || goalDraftKey !== draftKey || !CONSOLE_DRAFT_KEY.test(draftKey)) {
    throw new GoalStartAuthError();
  }
  return draftKey;
}

async function goalStartMessage(request: Request, draftKey: string): Promise<string> {
  if (request.headers.get("content-type") !== "application/json") throw new GoalStartAuthError();
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    throw new GoalStartAuthError();
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new GoalStartAuthError();
  const input = body as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes("message") || !keys.includes("operationId")
    || typeof input.message !== "string" || input.operationId !== draftKey) {
    throw new GoalStartAuthError();
  }
  return input.message;
}

function goalStartOwner(principal: RuntimePrincipal): { orgId: string; clerkUserId: string; clerkOrganizationId: string } | null {
  if (principal.authenticator !== "clerk" || principal.principalType !== "user") return null;
  const orgId = goalPrincipalAttribute(principal, "orgId");
  const clerkUserId = goalPrincipalAttribute(principal, "clerkUserId");
  const clerkOrganizationId = goalPrincipalAttribute(principal, "clerkOrganizationId");
  return orgId === null || clerkUserId === null || clerkOrganizationId === null
    ? null
    : { orgId, clerkUserId, clerkOrganizationId };
}

async function goalStartMemberIsEligible(
  owner: { orgId: string; clerkUserId: string; clerkOrganizationId: string },
  dependencies: GoalStartAuthDependencies
): Promise<boolean> {
  if (!dependencies.goalModeEnabled()) return false;
  const membership = await dependencies.getCurrentMembership(owner.orgId, {
    clerkUserId: owner.clerkUserId,
    clerkOrganizationId: owner.clerkOrganizationId
  });
  if (membership?.clerkOrganizationId !== owner.clerkOrganizationId) return false;
  return (await goalModeModelEligibility({
    orgId: owner.orgId,
    clerkUserId: owner.clerkUserId,
    clerkOrganizationId: owner.clerkOrganizationId,
    memberModelChoice: dependencies.memberModelChoice,
    userCodexIsLinked: dependencies.userCodexIsLinked,
    userClaudeIsLinked: dependencies.userClaudeIsLinked,
    memberByokProviders: dependencies.memberByokProviders
  })) === "eligible";
}

/**
 * Admits the exact initial message of a new Goal Mode chat. The proof returned
 * here is server-owned session auth state, not a browser header the next turn
 * may assert for itself.
 */
export async function goalStartPrincipalForRequest(
  request: Request,
  principal: RuntimePrincipal,
  dependencies: GoalStartAuthDependencies = goalStartAuthDependencies
): Promise<RuntimePrincipal> {
  if (!goalStartAttempt(request)) return principal;
  const owner = goalStartOwner(principal);
  if (owner === null) throw new GoalStartAuthError();
  const url = new URL(request.url);
  if (request.method !== "POST" || url.pathname !== "/eve/v1/session" || url.search || url.hash) throw new GoalStartAuthError();
  const draftKey = goalStartDraftKey(request);
  const message = await goalStartMessage(request, draftKey);
  const tenant = await dependencies.getTenant(owner.orgId);
  if (tenant === null) throw new GoalStartAuthError();
  try {
    await dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
      const draft = await dependencies.getGoalDraftStart({
        orgId: owner.orgId,
        draftKey,
        ownerClerkUserId: owner.clerkUserId
      });
      if (draft === null || createHash("sha256").update(message).digest("hex") !== draft.expectedMessageDigest
        || !await goalStartMemberIsEligible(owner, dependencies)) {
        throw new GoalStartAuthError();
      }
    });
  } catch (cause) {
    if (cause instanceof GoalStartAuthError) throw cause;
    throw new GoalStartAuthError();
  }
  return {
    ...principal,
    attributes: {
      ...principal.attributes,
      goalStartDraftKey: draftKey,
      goalStartVerified: "1"
    }
  };
}

/** Rechecks a server-admitted new Goal start immediately before its first model call. */
export async function goalStartModelExecutionIsCurrent(
  principal: RuntimePrincipal,
  dependencies: GoalStartAuthDependencies = goalStartAuthDependencies
): Promise<boolean> {
  if (goalPrincipalAttribute(principal, "goalStartVerified") !== "1") return false;
  const owner = goalStartOwner(principal);
  if (owner === null) return false;
  const tenant = await dependencies.getTenant(owner.orgId);
  if (tenant === null) return false;
  try {
    return await dependencies.withTenantDatabase(tenant.postgresUrl, async () =>
      await goalStartMemberIsEligible(owner, dependencies)
    );
  } catch {
    return false;
  }
}

/** Rejects a reserved dispatch marker before a non-Goal auth path can accept it. */
export async function rejectReservedGoalDispatchMarker(request: Request): Promise<void> {
  const sessionId = addressedSessionId(request);
  if (request.method !== "POST" || sessionId === null || new URL(request.url).pathname !== `/eve/v1/session/${encodeURIComponent(sessionId)}`) return;
  try {
    const body = await request.clone().json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return;
    const input = body as Record<string, unknown>;
    // Eve only trusts its route and auth, never a browser-supplied role or turn
    // policy. Any ordinary session POST carrying the exact reserved value is
    // refused before it can be model or transcript input.
    if (parseGoalDispatchMarker(input.message) !== null) {
      throw new GoalDispatchAuthError();
    }
  } catch (cause) {
    if (cause instanceof GoalDispatchAuthError) throw cause;
    // The normal Eve route owns malformed JSON errors. This guard only reserves
    // the valid, exact marker syntax.
  }
}

/**
 * Revalidates the complete Goal capability chain at model execution time. A
 * redeemed dispatch is admission to this turn, not standing inference authority
 * after the owner, membership, or goal lifecycle changes.
 */
export async function goalModelExecutionIsCurrent(
  principal: RuntimePrincipal,
  sessionId: unknown,
  dependencies: GoalDispatchAuthDependencies = goalDispatchAuthDependencies
): Promise<boolean> {
  const reject = (outcome: string, fields: Omit<GoalOperationalFields, "phase"> = {}): false => {
    logGoalOperationalEvent({ phase: "inference.authorization.rejected", ...fields, outcome });
    return false;
  };
  if (!dependencies.goalModeEnabled()) return reject("rollout_disabled");
  if (principal.authenticator !== "goal" || typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 500) return reject("invalid_admission");
  const orgId = goalPrincipalAttribute(principal, "orgId");
  const dispatchId = goalPrincipalAttribute(principal, "goalDispatchId");
  const ownerClerkUserId = goalPrincipalAttribute(principal, "clerkUserId");
  const ownerClerkOrganizationId = goalPrincipalAttribute(principal, "clerkOrganizationId");
  const claimedSessionId = goalPrincipalAttribute(principal, "goalSessionId");
  const sessionGeneration = goalPrincipalVersion(principal, "goalSessionGeneration");
  const goalStateVersion = goalPrincipalVersion(principal, "goalStateVersion");
  const dispatchStateVersion = goalPrincipalVersion(principal, "goalDispatchStateVersion");
  if (orgId === null || dispatchId === null || ownerClerkUserId === null || ownerClerkOrganizationId === null
    || claimedSessionId !== sessionId || sessionGeneration === null || goalStateVersion === null || dispatchStateVersion === null) return reject("invalid_admission");
  const scope = { orgId, sessionId, dispatchId, generation: sessionGeneration, goalStateVersion, dispatchStateVersion };
  logGoalOperationalEvent({ phase: "inference.authorization.started", ...scope });
  const tenant = await dependencies.getTenant(orgId);
  if (tenant === null) return reject("tenant_unavailable", scope);
  try {
    return await dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
      const dispatch = await dependencies.getDispatch(orgId, dispatchId);
      if (dispatch === null || dispatch.orgId !== orgId || dispatch.sessionId !== sessionId || dispatch.sessionGeneration !== sessionGeneration
        || dispatch.goalStateVersion !== goalStateVersion || !["sending", "accepted"].includes(dispatch.status)
        || (dispatch.status === "sending" && dispatch.stateVersion !== dispatchStateVersion)
        || (dispatch.status === "accepted" && dispatch.stateVersion !== dispatchStateVersion + 1)) return reject("dispatch_ineligible", {
          ...scope, ...(dispatch === null ? {} : { dispatchStateVersion: dispatch.stateVersion }),
          errorCode: dispatch === null ? "dispatch_missing"
            : dispatch.orgId !== orgId || dispatch.sessionId !== sessionId || dispatch.sessionGeneration !== sessionGeneration || dispatch.goalStateVersion !== goalStateVersion
              ? "dispatch_coordinates" : !["sending", "accepted"].includes(dispatch.status) ? "dispatch_status" : "dispatch_state_version"
        });
      const goal = await dependencies.getGoal(orgId, dispatch.goalId);
      if (goal === null || goal.orgId !== orgId || goal.goalId !== dispatch.goalId || goal.lifecycleStatus !== "active"
        || goal.sessionId !== sessionId || goal.sessionGeneration !== sessionGeneration || goal.currentBudgetEpoch !== dispatch.budgetEpoch
        || (dispatch.status === "sending" && goal.stateVersion !== goalStateVersion)
        || (dispatch.status === "accepted" && !activeAcceptedGoalTurnVersionIsCurrent(goal.stateVersion, goalStateVersion))
        || goal.ownerClerkUserId !== ownerClerkUserId || goal.ownerClerkOrganizationId !== ownerClerkOrganizationId) return reject("goal_ineligible", {
          ...scope, ...(goal === null ? {} : { goalStateVersion: goal.stateVersion, lifecycleStatus: goal.lifecycleStatus, pauseReason: goal.pauseReason }),
          errorCode: goal === null ? "goal_missing" : goal.orgId !== orgId || goal.goalId !== dispatch.goalId ? "goal_identity"
            : goal.lifecycleStatus !== "active" ? "goal_lifecycle"
              : goal.sessionId !== sessionId || goal.sessionGeneration !== sessionGeneration ? "goal_session"
                : goal.currentBudgetEpoch !== dispatch.budgetEpoch ? "goal_budget"
                  : goal.ownerClerkUserId !== ownerClerkUserId || goal.ownerClerkOrganizationId !== ownerClerkOrganizationId ? "goal_owner" : "goal_state_version"
        });
      const membership = await dependencies.getCurrentMembership(orgId, {
        clerkUserId: ownerClerkUserId,
        clerkOrganizationId: ownerClerkOrganizationId
      });
      if (membership?.clerkOrganizationId !== ownerClerkOrganizationId) return reject("membership_unavailable", scope);
      const eligibility = await goalModeModelEligibility({
        orgId,
        clerkUserId: ownerClerkUserId,
        clerkOrganizationId: ownerClerkOrganizationId,
        memberModelChoice: dependencies.memberModelChoice,
        userCodexIsLinked: dependencies.userCodexIsLinked,
    userClaudeIsLinked: dependencies.userClaudeIsLinked,
        memberByokProviders: dependencies.memberByokProviders
      });
      return eligibility === "eligible" || reject(eligibility, scope);
    });
  } catch (error) {
    logGoalOperationalFailure({ phase: "inference.authorization.failed", ...scope }, error);
    return false;
  }
}

/**
 * Redeems a single reserved dispatch and rebuilds a service principal bound to
 * its current owner. It deliberately never accepts a forwarded principal.
 */
export async function goalDispatchPrincipalForRequest(
  request: Request,
  env: Readonly<Record<string, string | undefined>> = process.env,
  dependencies: GoalDispatchAuthDependencies = goalDispatchAuthDependencies
): Promise<RuntimePrincipal | null> {
  if (!goalDispatchAttempt(request)) return null;
  const expectedBearer = env.PUFFLE_GATEWAY_TOKEN?.trim();
  if (!expectedBearer || request.headers.get("authorization") !== `Bearer ${expectedBearer}`) throw new GoalDispatchAuthError();
  const url = new URL(request.url);
  if (request.method !== "POST" || url.search || url.hash) throw new GoalDispatchAuthError();
  const orgId = goalDispatchHeader(request, "x-puffle-org");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) throw new GoalDispatchAuthError();
  const dispatchId = goalDispatchHeader(request, "x-puffle-goal-dispatch-id");
  const reservationToken = goalDispatchHeader(request, "x-puffle-goal-reservation-token");
  const claimToken = goalDispatchHeader(request, "x-puffle-goal-claim-token");
  const sessionId = goalDispatchHeader(request, "x-puffle-goal-session-id");
  const sessionGeneration = goalDispatchVersion(request, "x-puffle-goal-session-generation");
  const stateVersion = goalDispatchVersion(request, "x-puffle-goal-state-version");
  const goalStateVersion = goalDispatchVersion(request, "x-puffle-goal-goal-state-version");
  if (url.pathname !== `/eve/v1/session/${encodeURIComponent(sessionId)}`) throw new GoalDispatchAuthError();
  if (!dependencies.goalModeEnabled()) throw new GoalDispatchAuthError();
  try {
    const tenant = await dependencies.getTenant(orgId);
    if (tenant === null) throw new GoalDispatchAuthError();
    return await dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
      const dispatch = await dependencies.getDispatch(orgId, dispatchId);
      if (!dispatch || dispatch.orgId !== orgId || dispatch.sessionId !== sessionId || dispatch.sessionGeneration !== sessionGeneration ||
          dispatch.stateVersion !== stateVersion || dispatch.goalStateVersion !== goalStateVersion) throw new GoalDispatchAuthError();
      await goalDispatchMessage(request, dispatch);
      const goal = await dependencies.getGoal(orgId, dispatch.goalId);
      if (!goal || goal.sessionId !== sessionId || goal.sessionGeneration !== sessionGeneration || goal.lifecycleStatus !== "active"
          || goal.stateVersion !== goalStateVersion || goal.ownerClerkUserId.length === 0 || goal.ownerClerkOrganizationId.length === 0) {
        throw new GoalDispatchAuthError();
      }
      const membership = await dependencies.getCurrentMembership(orgId, {
        clerkUserId: goal.ownerClerkUserId,
        clerkOrganizationId: goal.ownerClerkOrganizationId
      });
      const modelEligibility = await goalModeModelEligibility({
        orgId,
        clerkUserId: goal.ownerClerkUserId,
        clerkOrganizationId: goal.ownerClerkOrganizationId,
        memberModelChoice: dependencies.memberModelChoice,
        userCodexIsLinked: dependencies.userCodexIsLinked,
    userClaudeIsLinked: dependencies.userClaudeIsLinked,
        memberByokProviders: dependencies.memberByokProviders
      });
      if (membership === null || modelEligibility !== "eligible") throw new GoalDispatchAuthError();
      const redeemed = await dependencies.redeemDispatch({
        orgId,
        dispatchId,
        expectedStateVersion: stateVersion,
        expectedSessionId: sessionId,
        expectedSessionGeneration: sessionGeneration,
        expectedGoalStateVersion: goalStateVersion,
        claimToken,
        reservationToken
      });
      if (!redeemed) throw new GoalDispatchAuthError();
      return {
        attributes: {
          orgId,
          clerkUserId: goal.ownerClerkUserId,
          clerkOrganizationId: membership.clerkOrganizationId,
          goalDispatchId: dispatchId,
          goalDispatchStateVersion: String(redeemed.stateVersion),
          goalSessionId: sessionId,
          goalSessionGeneration: String(sessionGeneration),
          goalStateVersion: String(goalStateVersion)
        },
        authenticator: "goal",
        principalId: `goal:${dispatchId}:${goal.ownerClerkUserId}`,
        principalType: "service"
      };
    });
  } catch (cause) {
    if (cause instanceof GoalDispatchAuthError) throw cause;
    throw new GoalDispatchAuthError();
  }
}

function isRetryableSessionOwnerError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown }).code;
  if (
    /PostgresError|connection|connect|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|closed|terminated|unavailable|too many|pool|network/i.test(
      message,
    )
  )
    return true;
  if (typeof code === "string")
    return /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|0800[136]|57P03|40001|53\d{3}|55P03)$/i.test(code);
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

async function withSessionOwnerRetry<T>(fn: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= SESSION_OWNER_RETRY_DELAYS_MS.length; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === SESSION_OWNER_RETRY_DELAYS_MS.length) break;
      if (!isRetryableSessionOwnerError(error)) throw error;
      await sleep(SESSION_OWNER_RETRY_DELAYS_MS[attempt] ?? 0);
    }
  }
  throw lastError;
}


export function localDevAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (authProvider(env) === "selfhost") return false;
  if (env.PUFFLE_ENABLE_LOCAL_AUTH === "1") return true;
  return env.NODE_ENV !== "production" && env.PUFFLE_DISABLE_LOCAL_AUTH !== "1";
}

/** Limits provider OIDC to Eve's signed, single-use connection callback route. */
export function connectionCallbackOnly(strategy: AuthFn<Request>): AuthFn<Request> {
  return (request) => {
    const path = new URL(request.url).pathname;
    const callback = /^\/eve\/v1\/connections\/[^/]+\/callback\/[^/]+\/?$/.test(path);
    if (!callback || (request.method !== "GET" && request.method !== "POST")) return null;
    return strategy(request);
  };
}

/**
 * The session a request to `/eve/v1/*` is addressed to, or null when it names
 * none. Session creation names no session. Every other session route, including
 * stream, cancel, clear, compact and reset, carries the id in the path, so one
 * match covers all of them.
 */
export function addressedSessionId(request: Request): string | null {
  const match = /^\/eve\/v1\/session\/([^/]+)/.exec(new URL(request.url).pathname);
  if (match?.[1] === undefined) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

/**
 * Whether this org may act on the session the request names. eve stores every
 * session in one world under an id that says nothing about who it belongs to,
 * so being signed in is not by itself an answer to "may I read this chat":
 * without this, any signed-in user could replay another org's conversation by
 * naming its id, which is exactly what a chat url makes easy to type.
 *
 * A session nobody has claimed is allowed through. Ownership is recorded when a
 * session takes its first turn, so an unclaimed id is either a session being
 * started right now by this very caller or one that does not exist, which eve
 * answers with its own 404. Refusing it instead would make the console fail on
 * the chat the person is in the middle of starting.
 *
 * A session whose owner is the organization rather than a person is one written
 * before members were recorded. Every member may read it, but only a verified
 * organization manager may write it, matching the console's treatment of this
 * legacy data.
 */
const sessionReaders = new WeakMap<Request, string | null>();
const agentSessionReaders = new WeakMap<Request, () => Promise<boolean>>();

/**
 * The member a session read was admitted for, or null when it carried no
 * verified member. An open stream uses it to stop a reader who is not the
 * owner once the chat turns private.
 */
export function admittedSessionReader(request: Request): string | null {
  return sessionReaders.get(request) ?? null;
}

/** Rechecks the agent sharing that admitted a reader to an agent's conversation. */
export function admittedAgentSessionReader(request: Request): (() => Promise<boolean>) | undefined {
  return agentSessionReaders.get(request);
}

const transcriptRepairReads = new WeakSet<Request>();

/**
 * Records a stream read admitted by a claimed transcript recovery job's own
 * credential. That credential is verified in the tenant database and bound to
 * the one session the claim names, and the job only rebuilds that session's
 * own archived history, so it is not a member reading someone else's chat.
 */
export function admitTranscriptRepairRead(request: Request): void {
  transcriptRepairReads.add(request);
}

/** Whether this stream read is a verified transcript repair, not a member. */
export function isTranscriptRepairRead(request: Request): boolean {
  return transcriptRepairReads.has(request);
}

/** Whether the addressed session is readable only by its owner. */
export async function addressedSessionOwnerOnly(request: Request): Promise<boolean> {
  const sessionId = addressedSessionId(request);
  if (sessionId === null) return false;
  return (await withSessionOwnerRetry(() => sessionOwnerIdentity(sessionId)))?.ownerOnly === true;
}

async function agentRunSessionReadable(orgId: string, sessionId: string, principal: RuntimePrincipal): Promise<boolean> {
  const principalId = principalStringAttribute(principal, "clerkUserId");
  const clerkOrganizationId = principalStringAttribute(principal, "clerkOrganizationId");
  if (principalId === null || clerkOrganizationId === null) return false;
  try {
    const tenant = await getTenant(orgId);
    if (tenant === null) return false;
    return await withTenantDatabase(tenant.postgresUrl,
      () => automationRunSessionVisibleTo(orgId, sessionId, { principalId, clerkOrganizationId }));
  } catch {
    return false;
  }
}

export async function ownsAddressedSession(
  request: Request,
  orgId: string,
  principal?: RuntimePrincipal
): Promise<boolean> {
  const sessionId = addressedSessionId(request);
  if (sessionId === null) return true;
  if (request.method === "GET" || request.method === "HEAD") {
    sessionReaders.set(request, principal === undefined ? null : memberId({ principalId: principal.principalId }));
  }
  const owner = await withSessionOwnerRetry(() => sessionOwnerIdentity(sessionId));
  if (owner === null) return true;
  if (owner.tenantId !== orgId) return false;
  if (request.method === "GET" || request.method === "HEAD") {
    // A member's chat is replayed by its owner and by whoever they shared it
    // with; one that read the owner's private content only by its owner.
    const reader = principal === undefined ? null : memberId({ principalId: principal.principalId });
    if ((reader !== null && owner.principalId !== null && reader === memberId({ principalId: owner.principalId }))
      || sessionSharedWith(owner, reader)) return true;
    // An agent's conversation is replayed by whoever the agent is shared
    // with. Its stream closes once the chat turns owner-only or the agent
    // stops being shared with them.
    if (owner.ownerOnly === true || principal === undefined || !await agentRunSessionReadable(orgId, sessionId, principal)) return false;
    sessionReaders.set(request, reader);
    agentSessionReaders.set(request, () => agentRunSessionReadable(orgId, sessionId, principal));
    return true;
  }
  if (owner.principalId === null) {
    if (principal === undefined) return false;
    return canManageWorkspaceConfig({
      principalType: principal.principalType,
      clerkOrganizationId: stringAttribute(principal.attributes, "clerkOrganizationId"),
      clerkOrganizationRole: stringAttribute(principal.attributes, "clerkOrganizationRole"),
      clerkOrganizationPermissions: stringArrayAttribute(principal.attributes, "clerkOrganizationPermissions")
    });
  }
  return principal !== undefined && memberId({ principalId: principal.principalId }) === memberId({ principalId: owner.principalId });
}

function stringAttribute(
  attributes: Readonly<Record<string, string | readonly string[]>>,
  name: string
): string | undefined {
  const value = attributes[name];
  return typeof value === "string" ? value : undefined;
}

function stringArrayAttribute(
  attributes: Readonly<Record<string, string | readonly string[]>>,
  name: string
): readonly string[] | undefined {
  const value = attributes[name];
  return Array.isArray(value) ? value : undefined;
}


/**
 * The bearer prefix of a transcript recovery credential. Its only purpose is
 * routing the request to this strategy; the credential itself is verified
 * against the claim stored in the tenant database, never the prefix.
 */
export const TRANSCRIPT_RECOVERY_BEARER_PREFIX = "ptr_";

export class TranscriptRecoveryAuthError extends Error {
  constructor(message = "transcript recovery authorization was refused") {
    super(message);
    this.name = "TranscriptRecoveryAuthError";
  }
}

export interface TranscriptRecoveryAuthDependencies {
  getTenant(orgId: string): Promise<{ postgresUrl: string } | null>;
  withTenantDatabase<T>(postgresUrl: string, work: () => Promise<T>): Promise<T>;
  findCapability(input: {
    orgId: string;
    capabilityHash: string;
  }): Promise<TranscriptRecoveryCapabilityGrant | null>;
}

const transcriptRecoveryAuthDependencies: TranscriptRecoveryAuthDependencies = {
  getTenant,
  withTenantDatabase,
  findCapability: findTranscriptRecoveryCapability
};

const TRANSCRIPT_RECOVERY_STREAM_PATH = /^\/eve\/v1\/session\/([^/]+)\/stream\/?$/;

/**
 * Admits one claimed recovery's reads of exactly its recorded source stream.
 *
 * The credential is minted with the claim, bound to that claim's lease, its
 * organization, and the source session the claim resolved; the row stores
 * only its hash. `x-puffle-org` locates the tenant the way the goal dispatch
 * path does, but it decides nothing: the hash lookup happens inside that
 * tenant's database and every authorization fact (org, session, live lease)
 * comes from the stored claim. A forged org lands in a tenant that holds no
 * matching claim and is refused. The credential is not a session ticket;
 * only GET of the bound stream path passes, any other method or route is a
 * refusal, and multiple reads are expected within one attempt.
 */
export async function transcriptRecoveryPrincipalForRequest(
  request: Request,
  dependencies: TranscriptRecoveryAuthDependencies = transcriptRecoveryAuthDependencies
): Promise<RuntimePrincipal | null> {
  const authorization = request.headers.get("authorization");
  const token = authorization?.startsWith(`Bearer ${TRANSCRIPT_RECOVERY_BEARER_PREFIX}`)
    ? authorization.slice("Bearer ".length)
    : null;
  if (token === null) return null;
  const orgId = request.headers.get("x-puffle-org");
  if (!orgId || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(orgId)) throw new TranscriptRecoveryAuthError();
  const url = new URL(request.url);
  const match = request.method !== "GET" || url.hash
    ? null
    : TRANSCRIPT_RECOVERY_STREAM_PATH.exec(url.pathname);
  if (match === null || match[1] === undefined) throw new TranscriptRecoveryAuthError();
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(match[1]);
  } catch {
    throw new TranscriptRecoveryAuthError();
  }
  const capabilityHash = createHash("sha256").update(token).digest("hex");
  try {
    const tenant = await dependencies.getTenant(orgId);
    if (tenant === null) throw new TranscriptRecoveryAuthError();
    return await dependencies.withTenantDatabase(tenant.postgresUrl, async () => {
      const grant = await dependencies.findCapability({ orgId, capabilityHash });
      if (grant === null || grant.orgId !== orgId || grant.sourceSessionId !== sessionId) {
        throw new TranscriptRecoveryAuthError();
      }
      return {
        attributes: {
          orgId: grant.orgId,
          recoveryChatSessionId: grant.chatSessionId,
          recoverySourceSessionId: grant.sourceSessionId
        },
        authenticator: "transcript-recovery",
        principalId: `recovery:${grant.orgId}:${grant.chatSessionId}`,
        principalType: "service"
      };
    });
  } catch (cause) {
    if (cause instanceof TranscriptRecoveryAuthError) throw cause;
    throw new TranscriptRecoveryAuthError();
  }
}
