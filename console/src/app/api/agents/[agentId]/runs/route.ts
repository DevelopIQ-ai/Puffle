import { after, NextResponse } from "next/server";
import { AutomationAdmissionFrozenError, createAutomationDefinitionRun, getAutomationDefinitionRun } from "@puffle/memory";
import { z } from "zod";
import { automationDefinitionOwnedBy, automationDefinitionVisibleTo, directAutomationAdapters, getDirectAutomationDefinition, listDirectAutomationDefinitionRuns } from "../../../../../../../agent/lib/automation-definition-authoring";
import { wakeAutomationQueue } from "../../../../../../../agent/lib/automation-preview-dispatch";
import { eveInternalConnection } from "../../../../../../../agent/lib/eve-internal-connection";
import { withConsoleOrg } from "@/lib/server/console";
import { projectDirectAgentRun } from "@/lib/server/direct-agents";
type Context = { params: Promise<{ agentId: string }> };
const manualRunInput = z.object({ requestId: z.string().uuid() }).strict();

export async function POST(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = manualRunInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid_manual_run" }, { status: 400 });
    const { agentId } = await context.params;
    const definition = await getDirectAutomationDefinition(orgId, agentId);
    if (!definition) return NextResponse.json({ ok: false, error: "agent_not_found" }, { status: 404 });
    const owner = { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId };
    if (!automationDefinitionOwnedBy(definition, owner)) {
      return NextResponse.json({ ok: false, error: "agent_owner_required", message: "Only the agent's owner can run it." }, { status: 403 });
    }
    const { requestId } = parsed.data;
    const existing = await getAutomationDefinitionRun(orgId, requestId);
    if (existing) {
      if (existing.automationId !== agentId || existing.occurrence.source !== "manual") {
        return NextResponse.json({ ok: false, error: "manual_run_request_conflict" }, { status: 409 });
      }
      return NextResponse.json({ ok: true, run: projectDirectAgentRun(existing) }, { status: 202 });
    }
    if (!definition.enabled || definition.health?.status === "needs_attention") {
      return NextResponse.json({ ok: false, error: "agent_not_ready", message: "Turn this agent on and resolve any issues before running it." }, { status: 409 });
    }
    try {
      const run = await createAutomationDefinitionRun({ orgId, automationId: agentId, runId: requestId,
        occurrence: { deliveryId: `manual:${requestId}`, source: "manual", event: "run_now", occurredAt: new Date().toISOString(), payload: {} }
      }, directAutomationAdapters);
      // Start it now when the runtime's worker route is configured; the
      // minute dispatcher remains the fallback either way.
      if (process.env.VERCEL_ENV === "preview" || eveInternalConnection() !== null) after(() => wakeAutomationQueue(orgId, run.runId).catch(() => {
        console.warn("agent_run_now_wake_failed", { runId: run.runId });
      }));
      return NextResponse.json({ ok: true, run: projectDirectAgentRun(run) }, { status: 202 });
    } catch (cause) {
      if (cause instanceof AutomationAdmissionFrozenError) {
        return NextResponse.json({ ok: false, error: "automation_admission_frozen", message: "Agent runs are temporarily paused. Try again later." }, { status: 409 });
      }
      const message = cause instanceof Error ? cause.message : "";
      if (message === "direct agent tenant capacity is exhausted") {
        return NextResponse.json({ ok: false, error: "agent_capacity_exhausted", message: "Too many agent runs are waiting. Try again later." }, { status: 429 });
      }
      if (message === "agent definition not found" || message === "agent definition is not enabled with compatible adapters") {
        return NextResponse.json({ ok: false, error: "agent_not_ready", message: "This agent is no longer ready to run. Refresh and try again." }, { status: 409 });
      }
      throw cause;
    }
  }, "/api/agents/[agentId]/runs");
}
function decodeCursor(cursor: string): { createdAt: string; runId: string } {
  const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { createdAt?: unknown; runId?: unknown };
  if (typeof value.createdAt !== "string" || typeof value.runId !== "string") throw new Error("invalid cursor");
  return { createdAt: value.createdAt, runId: value.runId };
}
function encodeCursor(cursor: { createdAt: string; runId: string }): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}
export async function GET(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const url = new URL(request.url);
    const cursor = url.searchParams.get("cursor") ?? undefined;
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
      return NextResponse.json({ ok: false, error: "invalid_pagination" }, { status: 400 });
    }
    const agentId = (await context.params).agentId;
    const definition = await getDirectAutomationDefinition(orgId, agentId);
    if (!definition
      || !automationDefinitionVisibleTo(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) {
      return NextResponse.json({ ok: false, error: "agent_not_found" }, { status: 404 });
    }
    let before: { createdAt: string; runId: string } | undefined;
    try { before = cursor ? decodeCursor(cursor) : undefined; } catch {
      return NextResponse.json({ ok: false, error: "invalid_pagination" }, { status: 400 });
    }
    const page = await listDirectAutomationDefinitionRuns(orgId, agentId, { limit: limit ?? 50, before });
    return NextResponse.json({
      ok: true,
      runs: page.runs.map(projectDirectAgentRun),
      nextCursor: page.nextCursor ? encodeCursor(page.nextCursor) : null
    });
  }, "/api/agents/[agentId]/runs");
}
