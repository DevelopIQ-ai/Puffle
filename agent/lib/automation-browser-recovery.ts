import * as memory from "@puffle/memory";
import { cloudBrowserEnabled } from "./browser-cloud.ts";
import { automationDefinitionOwnedBy, getDirectAutomationDefinition } from "./automation-definition-authoring";
import { directAutomationComputerSessionId } from "./sandbox-scope.ts";
import { browserTaskAccountBinding } from "./browser-saved-logins.ts";

function savedLogin(value: string): { origin: string; account: string; confirmation: string } | null {
  try {
    const parsed = JSON.parse(value) as { format?: unknown; origin?: unknown; account?: unknown; confirmation?: unknown };
    if (parsed.format !== "private-saved-login-v1" || typeof parsed.origin !== "string"
      || typeof parsed.account !== "string" || typeof parsed.confirmation !== "string" || !parsed.confirmation) return null;
    const url = new URL(parsed.origin);
    if (url.protocol !== "https:" || url.origin !== parsed.origin || url.username || url.password) return null;
    return { origin: url.origin, account: parsed.account, confirmation: parsed.confirmation };
  } catch { return null; }
}

function ownerRecoveryDefinition(definition: Awaited<ReturnType<typeof getDirectAutomationDefinition>>) {
  if (!definition) return null;
  const { health, ...safeDefinition } = definition;
  const safeHealth = health === undefined ? undefined : (({ browserSession: _privateBrowserSession, ...visibleHealth }) => visibleHealth)(health);
  return { ...safeDefinition, ...(safeHealth === undefined ? {} : { health: safeHealth }) };
}

/** Older action holds did not record a website. Only one explicit website in
 * the failed task can select an owner-confirmed account; never pick a recent
 * login across unrelated sites or use the current, possibly edited task. */
function frozenTaskOrigin(instructions: string): string | null {
  const origins = new Set<string>();
  for (const [raw] of instructions.matchAll(/https?:\/\/[^\s<>"'()[\]`]+/giu)) {
    try {
      const url = new URL(raw.replace(/[.,;:!?]+$/u, ""));
      if (url.protocol !== "https:" || url.username || url.password) return null;
      origins.add(url.origin);
    } catch { return null; }
  }
  return origins.size === 1 ? [...origins][0]! : null;
}

export async function recoverAutomationBrowserForMember(caller: { orgId: string; principalId: string; clerkOrganizationId: string; sessionId?: string }, input: {
  automationId: string; failureToken?: string; action: "open" | "confirm" | "continue"; confirmedOrigin?: string; requestId?: string;
}) {
  if (!cloudBrowserEnabled()) {
    if (input.action === "continue") return { ok: false as const, error: "agent_browser_legacy_required" };
    if (!input.failureToken) return { ok: false as const, error: "agent_browser_recovery_stale" };
    const { recoverAutomationVmBrowserForMember } = await import("./automation-browser-vm-recovery.ts");
    return recoverAutomationVmBrowserForMember(caller, { ...input, failureToken: input.failureToken, action: input.action });
  }
  const definition = await getDirectAutomationDefinition(caller.orgId, input.automationId);
  if (!definition || !automationDefinitionOwnedBy(definition, caller)) return { ok: false as const, error: "agent_owner_required" };
  if (input.action === "continue" && input.requestId) {
    const accepted = await memory.getAutomationBrowserTaskAttempt({ orgId: caller.orgId, automationId: input.automationId,
      failureToken: input.failureToken, requestId: input.requestId });
    if (accepted && automationDefinitionOwnedBy(accepted.definition, caller)) return { ok: true as const, runId: accepted.runId,
      continuationRunId: (accepted.occurrence.payload as { continuationRunId: string }).continuationRunId };
  }
  const blocker = definition.health?.browserSession;
  if (!blocker || input.failureToken !== undefined && blocker.failureToken !== input.failureToken
    || input.action !== "continue" && input.failureToken === undefined) return { ok: false as const, error: "agent_browser_recovery_stale" };
  const failureToken = blocker.failureToken;
  const run = await memory.getAutomationDefinitionRun(caller.orgId, failureToken);
  if (!run || run.automationId !== input.automationId || run.status !== "failed") return { ok: false as const, error: "agent_browser_recovery_stale" };
  const principalId = `clerk:${caller.principalId.replace(/^clerk:/u, "")}`;
  if (input.action === "continue") {
    const { directAutomationAdapters } = await import("./automation-definition-authoring");
    let sourceSessionId = directAutomationComputerSessionId(caller.orgId, run.runId);
    let state = await memory.browserLoginSession(caller.orgId, sourceSessionId, principalId);
    if (!state?.challenge && run.sessionId) {
      sourceSessionId = run.sessionId;
      state = await memory.browserLoginSession(caller.orgId, sourceSessionId, principalId);
    }
    const originalChallenge = state?.challenge ? JSON.parse(state.challenge) as { account?: string; origin?: string } : null;
    const originalAccount = originalChallenge?.account;
    const origin = blocker.origin ?? originalChallenge?.origin ?? frozenTaskOrigin(run.definition.standingInstructions);
    if (!origin) return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
    try {
      const url = new URL(origin);
      if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
        return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
      }
    } catch { return { ok: false as const, error: "agent_browser_sign_in_verification_required" }; }
    if (!originalAccount) {
      let verified: string | null = null;
      if (caller.sessionId) {
        const current = await memory.browserLoginSession(caller.orgId, caller.sessionId, principalId);
        const expected = current?.challenge ? JSON.parse(current.challenge) as { account?: string; origin?: string; oidc?: { applicationOrigin?: string } } : null;
        if (current?.phase === "ready" && current.resumeRevision && !current.cancellationPending && expected?.account
          && (expected.origin === origin || expected.oidc?.applicationOrigin === origin)) verified = caller.sessionId;
      }
      verified ??= await memory.verifiedBrowserLoginSessionForOrigin(caller.orgId, principalId, origin);
      if (verified) {
        sourceSessionId = verified;
        state = await memory.browserLoginSession(caller.orgId, sourceSessionId, principalId);
        const expected = state?.challenge ? JSON.parse(state.challenge) as { account?: string; origin?: string; oidc?: { applicationOrigin?: string } } : null;
        if (state?.phase !== "ready" || !state.resumeRevision || state.cancellationPending || state.stoppingGeneration != null
          || !expected?.account || expected.origin !== origin && expected.oidc?.applicationOrigin !== origin) {
          return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
        }
      }
    }
    let website = origin;
    if (state?.challenge) {
      const challenge = JSON.parse(state.challenge) as { origin?: string; oidc?: { applicationOrigin?: string } };
      if (challenge.origin === origin && challenge.oidc?.applicationOrigin) website = challenge.oidc.applicationOrigin;
    }
    const accountBinding = state?.challenge ? browserTaskAccountBinding(state.challenge) : null;
    const expectedAccount = state?.challenge ? (JSON.parse(state.challenge) as { account?: string }).account : undefined;
    if (!accountBinding || !expectedAccount) return { ok: false as const, error: "agent_browser_sign_in_verification_required",
      website: origin, instruction: "Open this website in Browser and complete private account verification, then retry this agent's recovery. An already signed-in account still needs to be confirmed. Do not ask for credentials in chat." };
    const recovered = await memory.continueAutomationBrowserTask({ orgId: caller.orgId, automationId: input.automationId,
      failureToken, requestId: input.requestId, sourceSessionId,
      owner: { principalId: caller.principalId, clerkOrganizationId: caller.clerkOrganizationId }, website, origin, accountBinding, expectedAccount }, directAutomationAdapters);
    return recovered ? { ok: true as const, runId: recovered.runId,
      continuationRunId: (recovered.occurrence.payload as { continuationRunId: string }).continuationRunId }
      : { ok: false as const, error: "agent_browser_recovery_stale" };
  }
  if (!blocker.origin) return { ok: false as const, error: "agent_browser_outcome_verification_required" };
  if (blocker.reuseUnsupported && await memory.browserLoginReuseUnsupported(caller.orgId, principalId, new URL(blocker.origin).hostname)) {
    return { ok: false as const, error: "agent_browser_reuse_unsupported" };
  }
  if (input.action === "open") return { ok: true as const, privateSignInRequired: true as const, origin: blocker.origin };
  if (input.confirmedOrigin !== undefined && input.confirmedOrigin !== blocker.origin) {
    return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
  }
  if (blocker.outcomeUnknown) return { ok: false as const, error: "agent_browser_outcome_verification_required" };
  const problem = await memory.browserLoginAccessProblem(caller.orgId, principalId, blocker.origin);
  if (!problem || blocker.problemId !== problem.problemId || problem.resolvedAt === null || problem.removalStatus === "pending" || !problem.hasSavedCopy
      || problem.currentRemovalEpoch !== problem.removalEpoch || problem.currentConfirmedVersion <= problem.confirmedVersion) {
    return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
  }
  const copies = await memory.browserSiteLoginsWithRevision(caller.orgId, `clerk:${caller.principalId.replace(/^clerk:/u, "")}`);
  const site = new URL(blocker.origin).hostname;
  const current = copies.find(copy => copy.site === site && copy.removalStatus !== "pending"
    && Number(copy.removalEpoch ?? 0) === problem.currentRemovalEpoch);
  const login = current ? savedLogin(current.login) : null;
  if (!current || current.revision !== problem.currentConfirmedVersion || login?.origin !== blocker.origin) {
    return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
  }
  if (!await memory.resolveBrowserLoginAccessProblem({ orgId: caller.orgId,
    principalId, origin: blocker.origin,
    problemId: problem.problemId, expectedRemovalEpoch: problem.currentRemovalEpoch })) {
    return { ok: false as const, error: "agent_browser_recovery_stale" };
  }
  const resolved = await memory.confirmAutomationBrowserAccessProblem({ orgId: caller.orgId, principalId,
    problemId: problem.problemId, origin: blocker.origin, verifiedAt: new Date() });
  if (!resolved.includes(input.automationId)) return { ok: false as const, error: "agent_browser_recovery_stale" };
  const refreshed = ownerRecoveryDefinition(await getDirectAutomationDefinition(caller.orgId, input.automationId));
  return refreshed ? { ok: true as const, agent: refreshed } : { ok: false as const, error: "agent_browser_recovery_stale" };
}
