import {
  attachAutomationDefinitionSession,
  claimAutomationDefinitionDelivery,
  requeueAutomationDefinitionRun,
  requeueAutomationDefinitionRunAfterTurnFailure,
  completeAutomationDefinitionRun,
  failAutomationDefinitionRunForUnavailableOwner,
  getAutomationDefinitionRun,
  hasEarlierFinishedAutomationDefinitionRun,
  markAutomationDefinitionRunRunning,
  markAutomationDefinitionRunWaiting,
  parkAutomationDefinitionInputWait,
  resumeAutomationDefinitionInputWait,
  renewAutomationDefinitionRunLease,
  retryAutomationDefinitionDelivery,
  saveAutomationDefinitionResultRepairState,
  settleAutomationDefinitionDelivery,
  settleAutomationDefinitionRun,
  recordSessionOwner,
  carrySessionOwnerOnly,
  recordAutomationDefinitionModelNotice,
  recordAutomationDefinitionPartialOutput,
  getTenant,
  withActiveTenant,
  withTenant
} from "@puffle/memory";
import { consoleEnvironment, continueChat, saveChat, setChatRunStatus } from "../lib/console-store.ts";
import { restoreAutomationChatLineage } from "../lib/automation-chat-lineage.ts";

/**
 * Every ledger write the agent's runtime performs, pinned to its verified
 * tenant. These wrappers are the only way the automation channel, dispatcher
 * and lifecycle reach the run and delivery tables.
 */

export const markActiveAutomationDefinitionRunRunning = (input: Parameters<typeof markAutomationDefinitionRunRunning>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => markAutomationDefinitionRunRunning(input))).then(Boolean);

export const recordActiveAutomationDefinitionPartialOutput = (input: Parameters<typeof recordAutomationDefinitionPartialOutput>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => recordAutomationDefinitionPartialOutput(input))).then(Boolean);

export const attachActiveAutomationDefinitionSession = (input: Parameters<typeof attachAutomationDefinitionSession>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => attachAutomationDefinitionSession(input))).then(Boolean);

export const exposeActiveAutomationDefinitionSession = async (input: { orgId: string; sessionId: string; ownerPrincipalId: string; title: string }) => {
  await recordSessionOwner(input.sessionId, input.orgId, input.ownerPrincipalId);
  await withActiveTenant(input.orgId, tenant => withTenant(tenant, async () => {
    await saveChat(
      input.orgId,
      input.sessionId,
      input.title,
      null,
      null,
      input.ownerPrincipalId,
      { channel: "web", label: null, title: input.title }
    );
    try {
      await restoreAutomationChatLineage(input.orgId, input.sessionId, consoleEnvironment());
    } catch (cause) {
      // History reads retry this derivation. A failed index update must not
      // cancel the real work whose session was already accepted and exposed.
      console.warn("agent history link deferred", { sessionId: input.sessionId, cause });
    }
  }));
};

export const continueActiveAutomationDefinitionSession = async (input: { orgId: string; from: string; to: string }) => {
  // The continuation replays the run's history, so it inherits owner-only reading.
  await carrySessionOwnerOnly(input.from, input.to, input.orgId);
  return withActiveTenant(input.orgId, tenant => withTenant(tenant, () => continueChat(input.orgId, input.from, input.to))).then(Boolean);
};

export const activeAutomationHasEarlierFinishedRun = (orgId: string, automationId: string, runId: string) =>
  withActiveTenant(orgId, tenant => withTenant(tenant, () => hasEarlierFinishedAutomationDefinitionRun(orgId, automationId, runId))).then(result => {
    if (result === null) throw new Error("The agent run ledger is unavailable.");
    return result;
  });

// Read on every model step of an agent run to check its lease. A read changes
// nothing a suspension or database move must wait for, so it takes the cached
// active tenant row instead of a control-plane fence transaction.
export const getActiveAutomationDefinitionRun = async (orgId: string, runId: string) => {
  const tenant = await getTenant(orgId);
  return tenant === null ? null : withTenant(tenant, () => getAutomationDefinitionRun(orgId, runId));
};

export const recordActiveAutomationModelNotice = (input: Parameters<typeof recordAutomationDefinitionModelNotice>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => recordAutomationDefinitionModelNotice(input)));

export const settleActiveAutomationDefinitionRun = (input: Parameters<typeof settleAutomationDefinitionRun>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => settleAutomationDefinitionRun(input)));

export const failActiveAutomationDefinitionRunForUnavailableOwner = (input: Parameters<typeof failAutomationDefinitionRunForUnavailableOwner>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => failAutomationDefinitionRunForUnavailableOwner(input))).then(Boolean);

export const completeActiveAutomationDefinitionRun = (input: Parameters<typeof completeAutomationDefinitionRun>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => completeAutomationDefinitionRun(input))).then(result => result ?? { completed: false, deliveries: [] });

export const requeueActiveAutomationDefinitionRunAfterTurnFailure = (input: Parameters<typeof requeueAutomationDefinitionRunAfterTurnFailure>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => requeueAutomationDefinitionRunAfterTurnFailure(input))).then(Boolean);

export const requeueActiveAutomationDefinitionRun = (input: Parameters<typeof requeueAutomationDefinitionRun>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => requeueAutomationDefinitionRun(input))).then(Boolean);

export const claimActiveAutomationDefinitionDelivery = (input: Parameters<typeof claimAutomationDefinitionDelivery>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => claimAutomationDefinitionDelivery(input)));

export const settleActiveAutomationDefinitionDelivery = (input: Parameters<typeof settleAutomationDefinitionDelivery>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => settleAutomationDefinitionDelivery(input))).then(Boolean);

export const retryActiveAutomationDefinitionDelivery = (input: Parameters<typeof retryAutomationDefinitionDelivery>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => retryAutomationDefinitionDelivery(input))).then(Boolean);


export const saveActiveAutomationDefinitionResultRepairState = (input: Parameters<typeof saveAutomationDefinitionResultRepairState>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => saveAutomationDefinitionResultRepairState(input))).then(Boolean);

export const parkActiveAutomationDefinitionInputWait = (input: Parameters<typeof parkAutomationDefinitionInputWait>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => parkAutomationDefinitionInputWait(input))).then(Boolean);

export const resumeActiveAutomationDefinitionInputWait = (input: Parameters<typeof resumeAutomationDefinitionInputWait>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => resumeAutomationDefinitionInputWait(input))).then(Boolean);

export const renewActiveAutomationDefinitionRunLease = (input: Parameters<typeof renewAutomationDefinitionRunLease>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => renewAutomationDefinitionRunLease(input))).then(Boolean);

export const markActiveAutomationDefinitionRunWaiting = (input: Parameters<typeof markAutomationDefinitionRunWaiting>[0]) =>
  withActiveTenant(input.orgId, tenant => withTenant(tenant, () => markAutomationDefinitionRunWaiting(input))).then(Boolean);

export const setActiveAutomationConsoleStatus = async (input: { orgId: string; sessionId: string; status: "done" | "failed"; sequence: number }) => {
  try {
    await withActiveTenant(input.orgId, tenant => withTenant(tenant, () =>
      setChatRunStatus(input.orgId, input.sessionId, input.status, input.sequence)
    ));
  } catch (cause) {
    console.warn("agent console status deferred", { sessionId: input.sessionId, cause });
  }
};
