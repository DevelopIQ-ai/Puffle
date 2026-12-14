import { AutomationAdmissionFrozenError, getAutomationBrowserTaskAttempt, listAutomationDefinitionHeldWrites, releaseAutomationDefinitionHeldWrite } from "@puffle/memory";
import { NextResponse } from "next/server";
import { z } from "zod";
import { automationDefinitionOwnedBy, getDirectAutomationDefinition } from "../../../../../../../agent/lib/automation-definition-authoring";
import { withConsoleOrg } from "@/lib/server/console";
import { projectDirectAgent, projectHeldChanges } from "@/lib/server/direct-agents";

type Context = { params: Promise<{ agentId: string }> };
const browserInput = z.union([
  z.object({ continueBrowserTask: z.literal(true), failureToken: z.string().min(1).max(200), requestId: z.string().uuid().optional() }).strict(),
  z.object({ openBrowser: z.literal(true), failureToken: z.string().min(1).max(200) }).strict(),
  z.object({ confirmBrowserAccount: z.literal(true), failureToken: z.string().min(1).max(200), confirmedOrigin: z.string().min(1).max(300).optional() }).strict()
]);

/** A lost acceptance response is observed without dispatching another task. */
export async function GET(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const input = z.object({ failureToken: z.string().min(1).max(200), requestId: z.string().uuid() }).strict()
      .safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!input.success) return NextResponse.json({ error: "invalid_browser_task_lookup" }, { status: 400 });
    const automationId = (await context.params).agentId;
    const owner = { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId };
    const definition = await getDirectAutomationDefinition(orgId, automationId);
    if (!definition || !automationDefinitionOwnedBy(definition, owner)) {
      return NextResponse.json({ error: "agent_owner_required" }, { status: 403 });
    }
    const run = await getAutomationBrowserTaskAttempt({ orgId, automationId, ...input.data });
    const accepted = run && automationDefinitionOwnedBy(run.definition, owner) ? run : null;
    return NextResponse.json({ attempt: accepted ? { runId: accepted.runId,
      continuationRunId: (accepted.occurrence.payload as { continuationRunId: string }).continuationRunId } : null },
    { headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  });
}

const releaseInput = z.object({ releaseHeldChange: z.literal(true), runId: z.string().uuid(), operation: z.string().min(1).max(300),
  outcome: z.enum(["not_sent", "done"]) }).strict();

export async function POST(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await request.json().catch(() => null);
    // The owner checked the provider and says what happened to a change an
    // earlier run could not confirm; until then later runs will not repeat it.
    const release = releaseInput.safeParse(body);
    if (release.success) {
      const automationId = (await context.params).agentId;
      const definition = await getDirectAutomationDefinition(orgId, automationId);
      if (!definition || !automationDefinitionOwnedBy(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) {
        return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
      }
      const result = await releaseAutomationDefinitionHeldWrite({ orgId, automationId, runId: release.data.runId,
        operation: release.data.operation, outcome: release.data.outcome, releasedBy: `clerk:${caller.userId}` });
      if (result === "not_found") return NextResponse.json({ ok: false, error: "held_change_not_found" }, { status: 404 });
      if (result === "run_active") return NextResponse.json({ ok: false, error: "run_still_active" }, { status: 409 });
      return NextResponse.json({ ok: true, agent: { ...projectDirectAgent(definition),
        heldChanges: projectHeldChanges(await listAutomationDefinitionHeldWrites({ orgId, automationId })) } });
    }
    const browser = browserInput.safeParse(body);
    if (browser.success) {
      try {
        const { recoverAutomationBrowserForMember } = await import("../../../../../../../agent/lib/automation-browser-recovery");
        const result = await recoverAutomationBrowserForMember({ orgId, principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
          { automationId: (await context.params).agentId, failureToken: browser.data.failureToken,
            action: "continueBrowserTask" in browser.data ? "continue" : "openBrowser" in browser.data ? "open" : "confirm",
            ...("requestId" in browser.data ? { requestId: browser.data.requestId } : {}),
            ...("confirmedOrigin" in browser.data ? { confirmedOrigin: browser.data.confirmedOrigin } : {}) });
        if (!result.ok) return NextResponse.json(result, { status: result.error === "agent_owner_required" ? 403 : 409 });
        if ("agent" in result && result.agent) return NextResponse.json({ ok: true, agent: projectDirectAgent(result.agent) });
        return NextResponse.json(result, { status: "runId" in result ? 202 : 200, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      } catch (cause) {
        if (cause instanceof AutomationAdmissionFrozenError) return NextResponse.json({ ok: false, error: "agent_temporarily_unavailable" }, { status: 503 });
        return NextResponse.json({ ok: false, error: "agent_browser_unavailable" }, { status: 503 });
      }
    }
    return NextResponse.json({ ok: false, error: "invalid_agent_recovery_request" }, { status: 400 });
  }, "/api/agents/[agentId]/recovery");
}
