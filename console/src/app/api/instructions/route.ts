import { NextResponse } from "next/server";
import {
  INSTRUCTIONS_LIMIT,
  OrgConfigConflictError,
  OrgConfigError,
  orgInstructionsState,
  rollbackOrgInstructions,
  saveOrgInstructions
} from "../../../../../agent/lib/org-config";
import { canManageOrgConfig, withConsoleOrg, withConsoleOrgManager } from "@/lib/server/console";

function parseInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return null;
}

/**
 * The org's instructions block, appended to the shared prompt by
 * agent/instructions/org.ts. The org here always comes from the clerk session,
 * never from the request body, so one org cannot read or write another's.
 *
 * GET is available to every signed-in org member. PUT and POST require an org
 * admin or the `org:config:manage` permission.
 */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const state = await orgInstructionsState(orgId);
    const canManage = canManageOrgConfig(caller);
    return NextResponse.json({
      ok: true,
      markdown: state.markdown,
      revision: state.revision,
      tokens: state.tokens,
      tokenBudget: state.tokenBudget,
      limit: INSTRUCTIONS_LIMIT,
      canManage,
      readOnlyReason: canManage ? undefined : "insufficient_permissions"
    });
  }, "/api/instructions");
}

export async function PUT(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const markdown = body.markdown;
    if (typeof markdown !== "string") {
      return NextResponse.json({ ok: false, error: "markdown_required" }, { status: 400 });
    }
    const expectedRevision = parseInteger(body.expectedRevision);
    if (expectedRevision === null) {
      return NextResponse.json({ ok: false, error: "expected_revision_required" }, { status: 400 });
    }
    try {
      await saveOrgInstructions(orgId, markdown, caller.userId, expectedRevision);
    } catch (cause) {
      if (cause instanceof OrgConfigConflictError) {
        return NextResponse.json(
          { ok: false, error: "stale_revision", currentRevision: cause.currentRevision },
          { status: 409 }
        );
      }
      if (cause instanceof OrgConfigError) {
        return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
      }
      throw cause;
    }
    const next = await orgInstructionsState(orgId);
    return NextResponse.json({
      ok: true,
      markdown: next.markdown,
      revision: next.revision,
      tokens: next.tokens,
      tokenBudget: next.tokenBudget,
      limit: INSTRUCTIONS_LIMIT,
      canManage: true
    });
  }, "/api/instructions");
}

export async function POST(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const action = body.action;
    if (action !== "rollback") {
      return NextResponse.json({ ok: false, error: "unsupported_action" }, { status: 400 });
    }
    const targetRevision = parseInteger(body.targetRevision);
    if (targetRevision === null) {
      return NextResponse.json({ ok: false, error: "target_revision_required" }, { status: 400 });
    }
    const expectedRevision = parseInteger(body.expectedRevision);
    if (expectedRevision === null) {
      return NextResponse.json({ ok: false, error: "expected_revision_required" }, { status: 400 });
    }
    try {
      await rollbackOrgInstructions(orgId, targetRevision, caller.userId, expectedRevision);
    } catch (cause) {
      if (cause instanceof OrgConfigConflictError) {
        return NextResponse.json(
          { ok: false, error: "stale_revision", currentRevision: cause.currentRevision },
          { status: 409 }
        );
      }
      if (cause instanceof OrgConfigError) {
        return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
      }
      throw cause;
    }
    return NextResponse.json({ ok: true });
  }, "/api/instructions");
}
