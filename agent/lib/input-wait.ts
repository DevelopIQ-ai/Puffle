import {
  automationInputWaitId, claimAutomationDefinitionInputWaitDispatches, closeAutomationDefinitionInputWait, query,
  readAutomationInputWaitAnswer, recordAutomationDefinitionInputWaitDecision, resumeAutomationDefinitionInputWait,
  type AutomationInputWaitDispatch, type InputWaitResponse
} from "@puffle/memory";
import { inputWaitAnswerSchema as answerSchema } from "./input-wait-answers.ts";
import { answerAccessApproval, dispatchAccessRecovery } from "./access-recovery.ts";
import { isAutomationPrincipal } from "./automation-run-auth.ts";
import { withOrgScope, type OrgScopedContext } from "./org.ts";

/**
 * An unattended run that raises a card parks until a person answers it. The
 * answer must continue the run as the agent, not as the person: a turn started
 * by a person's identity cannot settle the agent's run. So the console hands the
 * answer to Puffle, Puffle records it, and the runtime gives Eve that exact
 * answer under the agent's own verified identity.
 */
export const INPUT_WAIT_ANSWER_ATTRIBUTE = "accessRecoveryInputWait";

async function dispatch(orgId: string, claim: AutomationInputWaitDispatch): Promise<boolean> {
  return dispatchAccessRecovery(orgId, { kind: "input", sessionId: claim.sessionId, token: claim.token });
}

/**
 * Records a verified member's answer to the cards an agent's run waits on and
 * starts giving it to Eve. `not_waiting` means the session has no such wait, so
 * the caller answers the card the ordinary way.
 */
export async function answerAgentInputWait(ctx: OrgScopedContext, input: { sessionId: string; responses: unknown }): Promise<{ status: "answered" | "not_waiting" | "forbidden" | "invalid" }> {
  const parsed = answerSchema.safeParse(input.responses);
  if (!parsed.success) return { status: "invalid" };
  return withOrgScope(ctx, async caller => {
    if (caller.principalType !== "user") return { status: "forbidden" as const };
    const responses = parsed.data.map((response): InputWaitResponse => ({ requestId: response.requestId,
      ...(response.optionId === undefined ? {} : { optionId: response.optionId }), ...(response.text === undefined ? {} : { text: response.text }) }));
    const decided = await recordAutomationDefinitionInputWaitDecision({ orgId: caller.orgId, sessionId: input.sessionId, responses, decidedBy: caller.principalId });
    if (decided === "invalid") return { status: "invalid" as const };
    if (decided === "none") {
      const parked = await parkedRunApproval(caller.orgId, input.sessionId, responses);
      if (parked === null) return { status: "not_waiting" as const };
      // A connector card the agent's run is parked on is answered through the
      // card's own decision route, which resumes the run as the agent. It is
      // never handed back to be answered as the person.
      const answered = await answerAccessApproval(ctx, { sessionId: input.sessionId, callId: parked.callId,
        requestId: parked.requestId, decision: parked.optionId === "approve" ? "approve" : "decline" });
      return { status: answered.status === "answered" ? "answered" as const : "forbidden" as const };
    }
    const [claim] = await claimAutomationDefinitionInputWaitDispatches({ orgId: caller.orgId, sessionId: input.sessionId, limit: 1 });
    // The minute sweep offers the answer again if this first hand-off fails.
    if (claim) await dispatch(caller.orgId, claim).catch(() => false);
    return { status: "answered" as const };
  });
}

/**
 * The connector approval this session's agent run is parked on, when the one
 * answered card is it. A code program's pause has no fixed operation, so its
 * card cannot use the renewable decision route the browser picks for fixed
 * operations, and it arrives here instead. Only a pause the run itself recorded
 * as its access wait qualifies, so an ordinary chat's card still goes to Eve.
 */
async function parkedRunApproval(orgId: string, sessionId: string, responses: readonly InputWaitResponse[]): Promise<{ callId: string; requestId: string; optionId: string } | null> {
  const [response] = responses;
  if (responses.length !== 1 || response === undefined || response.optionId === undefined) return null;
  const rows = await query<{ approval_call_id: string }>(`SELECT op.approval_call_id FROM executor_runs op
      JOIN automation_definition_runs run ON run.org_id=op.org_id AND run.session_id=op.approval_session_id
        AND run.access_wait_execution_id=op.execution_id AND run.status='running'
     WHERE op.org_id=$1 AND op.approval_session_id=$2 AND op.approval_request_id=$3
       AND op.state='awaiting_approval' AND op.approval_call_id IS NOT NULL
     LIMIT 2`, [orgId, sessionId, response.requestId]);
  return rows.length === 1 ? { callId: rows[0]!.approval_call_id, requestId: response.requestId, optionId: response.optionId } : null;
}

/** The minute sweep: gives Eve any recorded answer it has not taken yet. */
export async function recoverInputWaitDecisions(orgId: string): Promise<void> {
  for (const claim of await claimAutomationDefinitionInputWaitDispatches({ orgId })) {
    try { await dispatch(orgId, claim); } catch { console.info(JSON.stringify({ event: "input_wait_dispatch_deferred" })); }
  }
}

/**
 * Ends the wait when Eve reports the cards resolved. An answer Puffle gave as
 * the agent resumes the run, or closes it when the person declined. A card
 * answered some other way continues under another identity that cannot settle
 * the run, so the run closes visibly instead of waiting out its deadline.
 */
export async function settleInputWait(ctx: OrgScopedContext, resolutions: readonly InputWaitResolution[], runId?: string): Promise<void> {
  const sessionId = ctx.session.id;
  if (!sessionId || resolutions.length === 0) return;
  const requestIds = resolutions.map(resolution => resolution.requestId);
  const waitId = automationInputWaitId(requestIds);
  const current = ctx.session.auth.current;
  const answered = resolutions.every(resolution => resolution.outcome === "answered" || resolution.outcome === "approved");
  await withOrgScope(ctx, async caller => {
    // Since eve 0.82 an answer to a question continues the turn under the
    // identity that started it, not the answer's, so the marker Puffle put on
    // its own answer no longer reaches this hook. The run's own turn resolving
    // with exactly the answer Puffle recorded and handed over is the same proof.
    const asAgent = isAutomationPrincipal(current) && (current?.attributes?.[INPUT_WAIT_ANSWER_ATTRIBUTE] === waitId
      || await answeredByPuffle(caller.orgId, sessionId, waitId, current?.attributes?.runId, resolutions));
    const wait = { orgId: caller.orgId, sessionId, requestIds, ...(runId === undefined ? {} : { runId }) };
    if (asAgent && answered) await resumeAutomationDefinitionInputWait(wait);
    else if (asAgent) await closeAutomationDefinitionInputWait(wait);
    else await closeAutomationDefinitionInputWait({ ...wait, message: "The request was answered outside this run." });
  });
}

export type InputWaitResolution = { requestId: string; outcome: string; response?: { requestId: string; optionId?: string; text?: string } };

async function answeredByPuffle(orgId: string, sessionId: string, waitId: string, runId: unknown,
  resolutions: readonly InputWaitResolution[]): Promise<boolean> {
  if (typeof runId !== "string" || runId.length === 0) return false;
  const recorded = await readAutomationInputWaitAnswer({ orgId, sessionId, waitId, runId });
  if (!recorded || recorded.runId !== runId) return false;
  return resolutions.every(resolution => {
    const answer = recorded.responses.find(response => response.requestId === resolution.requestId);
    return answer !== undefined && (resolution.response === undefined
      || (resolution.response.optionId === answer.optionId && resolution.response.text === answer.text));
  });
}

/**
 * A cancelled agent turn ends the input wait its own run holds. The session is
 * shared with the owner's replies, so a cancelled turn with no run behind it
 * (a person's reply) leaves the run's wait alone.
 */
export async function cancelInputWaits(ctx: OrgScopedContext): Promise<void> {
  const sessionId = ctx.session.id;
  const current = ctx.session.auth.current;
  const runId = isAutomationPrincipal(current) ? current?.attributes?.runId : undefined;
  if (!sessionId || typeof runId !== "string" || runId.length === 0) return;
  await withOrgScope(ctx, caller => closeAutomationDefinitionInputWait({ orgId: caller.orgId, sessionId, runId }));
}
