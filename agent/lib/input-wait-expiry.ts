import { ensureDeploymentSecrets, claimExpiredAutomationInputWaitTurns, settleExpiredAutomationInputWaitTurn } from "@puffle/memory";
import { dispatchAccessRecovery } from "./access-recovery.ts";

async function cancelExpiredTurn(orgId: string, sessionId: string, _target: { turnId?: string; requestIds?: string[] }, runId: string): Promise<void> {
  await ensureDeploymentSecrets();
  if (!await dispatchAccessRecovery(orgId, { kind: "input-expired", runId, sessionId })) {
    throw new Error("Input wait cancellation was not acknowledged.");
  }
}

/** Retry from the existing failed run until its expired question closes. */
export async function recoverExpiredInputWaitTurns(orgId: string, cancel = cancelExpiredTurn): Promise<void> {
  await Promise.all((await claimExpiredAutomationInputWaitTurns(orgId)).map(async wait => {
    try {
      await cancel(orgId, wait.sessionId, wait.target, wait.runId);
      await settleExpiredAutomationInputWaitTurn({ orgId, ...wait });
    } catch {
      // Rotate a failed attempt behind untouched waits without losing its target.
      await settleExpiredAutomationInputWaitTurn({ orgId, ...wait, retry: true });
      console.info(JSON.stringify({ event: "input_wait_expiry_cancel_deferred", orgId, runId: wait.runId }));
    }
  }));
}
