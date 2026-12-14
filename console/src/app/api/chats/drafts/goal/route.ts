import { NextResponse } from "next/server";
import { prepareConsoleChatGoalDraft } from "@puffle/memory";
import { withConsoleOrg } from "@/lib/server/console";
import {
  GoalModeUnavailableError,
  GoalModeValidationError,
  createGoalModeDomain
} from "../../../../../../../agent/lib/chat-goals";

const DRAFT_KEY = /^draft-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function only(body: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(body).every((key) => fields.includes(key))
    && fields.every((field) => Object.hasOwn(body, field));
}

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const value = await request.json();
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function unavailable(error: GoalModeUnavailableError): NextResponse {
  const status = error.reason === "rollout_disabled" ? 503 : error.reason === "authorization_required" ? 403 : 409;
  return NextResponse.json({ ok: false, error: error.reason }, { status });
}

function invalidGoal(): NextResponse {
  return NextResponse.json({ ok: false, error: "invalid_goal" }, { status: 400 });
}

/** Prepares an owner-bound Goal Mode start before Eve creates the new chat. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const requestBody = await body(request);
    if (requestBody === null || !only(requestBody, ["draftKey", "objective", "successCriteria"])
      || typeof requestBody.draftKey !== "string" || !DRAFT_KEY.test(requestBody.draftKey)) return invalidGoal();
    try {
      const prepared = await createGoalModeDomain().prepare({
        orgId,
        member: { clerkUserId: caller.userId, clerkOrganizationId: caller.clerkOrgId },
        objective: requestBody.objective,
        successCriteria: requestBody.successCriteria
      });
      const draft = await prepareConsoleChatGoalDraft({
        orgId: prepared.orgId,
        draftKey: requestBody.draftKey,
        ownerClerkUserId: prepared.ownerClerkUserId,
        ownerClerkOrganizationId: prepared.ownerClerkOrganizationId,
        objective: prepared.objective,
        successCriteria: prepared.successCriteria
      });
      if (draft === null) return NextResponse.json({ ok: false, error: "goal_draft_conflict" }, { status: 409 });
      return NextResponse.json({ ok: true, draft }, { headers: { "cache-control": "private, no-store" } });
    } catch (cause) {
      if (cause instanceof GoalModeValidationError) return invalidGoal();
      if (cause instanceof GoalModeUnavailableError) return unavailable(cause);
      throw cause;
    }
  }, "/api/chats/drafts/goal");
}
