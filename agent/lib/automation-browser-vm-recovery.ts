import { randomUUID } from "node:crypto";
import { confirmAutomationBrowserSession, getAutomationDefinitionRun, sessionComputerOwner, sessionOwnerIdentity } from "@puffle/memory";
import { automationDefinitionOwnedBy, getDirectAutomationDefinition } from "./automation-definition-authoring";
import { BROWSER_PAGE_ORIGIN_SCRIPT, browserAuthObservation } from "./browser-auth";
import { executeBrowserHarnessScript } from "./browser-harness-execution";
import { ensureBrowserHarness } from "./browser-harness-provision";
import { admittedSessionComputerView, withBilledComputer } from "./direct-computer-billing";
import { directAutomationComputerSessionId, sessionComputerIdentity } from "./sandbox-scope";
import { keepSessionBrowserCookies } from "./computer";

export async function recoverAutomationVmBrowserForMember(caller: { orgId: string; principalId: string; clerkOrganizationId: string }, input: {
  automationId: string; failureToken: string; action: "open" | "confirm"; confirmedOrigin?: string;
}) {
  const definition = await getDirectAutomationDefinition(caller.orgId, input.automationId);
  if (!definition || !automationDefinitionOwnedBy(definition, caller)) return { ok: false as const, error: "agent_owner_required" };
  const blocker = definition.health?.browserSession;
  if (!blocker || blocker.failureToken !== input.failureToken) return { ok: false as const, error: "agent_browser_recovery_stale" };
  if (input.confirmedOrigin !== undefined && !browserAuthObservation({ ok: true, stdout: JSON.stringify({ origin: input.confirmedOrigin, status: "signed_in" }) })) {
    return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
  }
  const run = await getAutomationDefinitionRun(caller.orgId, input.failureToken);
  if (!run || run.automationId !== input.automationId || run.status !== "failed") return { ok: false as const, error: "agent_browser_recovery_stale" };
  const sessionId = directAutomationComputerSessionId(caller.orgId, run.runId);
  const owner = await sessionComputerOwner(sessionId);
  if (!owner || owner.tenantId !== caller.orgId) return { ok: false as const, error: "agent_browser_unavailable" };
  const browserOwner = await sessionOwnerIdentity(sessionId);
  if (browserOwner?.tenantId !== caller.orgId || browserOwner.principalId !== `automation:${input.automationId}`) return { ok: false as const, error: "agent_browser_unavailable" };
  if (input.action === "confirm" && blocker.outcomeUnknown) return { ok: false as const, error: "agent_browser_outcome_verification_required" };
  const identity = sessionComputerIdentity(caller.orgId, sessionId, owner.generation);
  const signal = AbortSignal.timeout(30_000);
  const verifiedAt = new Date();
  const observation = await withBilledComputer(identity, async computer => {
    await ensureBrowserHarness(computer);
    if (input.action === "open") return null;
    const observed = browserAuthObservation(await executeBrowserHarnessScript(computer, {
      callId: `browser-recovery:${randomUUID()}`, script: BROWSER_PAGE_ORIGIN_SCRIPT, abortSignal: signal
    }));
    if (observed !== null
        && (input.confirmedOrigin === undefined ? !blocker.origin || observed.origin === blocker.origin : observed.origin === input.confirmedOrigin)) {
      await keepSessionBrowserCookies(computer, identity);
    }
    return observed;
  });
  if (input.action === "open") {
    const computer = await admittedSessionComputerView(identity, { wake: true, browser: "wait", show: "browser" });
    return computer.url ? { ok: true as const, computerUrl: computer.url } : { ok: false as const, error: "agent_browser_unavailable" };
  }
  if (observation === null || input.confirmedOrigin !== undefined && observation.origin !== input.confirmedOrigin) {
    return { ok: false as const, error: "agent_browser_sign_in_verification_required" };
  }
  if (blocker.origin && observation.origin !== blocker.origin && input.confirmedOrigin === undefined) {
    return { ok: true as const, originConfirmationRequired: observation.origin };
  }
  if (!await confirmAutomationBrowserSession({ orgId: caller.orgId, automationId: input.automationId,
    principalId: caller.principalId, failureToken: input.failureToken, verifiedOrigin: observation.origin, verifiedAt,
    ...(input.confirmedOrigin === undefined ? {} : { confirmedOrigin: input.confirmedOrigin }) })) {
    return { ok: false as const, error: "agent_browser_recovery_stale" };
  }
  return { ok: true as const, agent: await getDirectAutomationDefinition(caller.orgId, input.automationId) };
}
