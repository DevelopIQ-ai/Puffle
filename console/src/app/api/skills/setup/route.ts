import { NextResponse } from "next/server";
import { skillSetupStatus } from "../../../../../../agent/lib/skill-setup";
import { withConsoleOrg, withConsoleOrgManager } from "@/lib/server/console";
import { consoleMemberOrgContext } from "@/lib/server/connections";
import { decideSkillProposal } from "../../../../../../agent/lib/skill-proposals";
import { OrgConfigConflictError, OrgConfigError } from "../../../../../../agent/lib/org-config";
import { runSkillProviderPreparation } from "../../../../../../agent/lib/skill-provider-preparation";

export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const name = new URL(request.url).searchParams.get("name");
    if (!name || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name)) return NextResponse.json({ ok: false, error: "skill_name_required" }, { status: 400 });
    const setup = await skillSetupStatus(consoleMemberOrgContext(orgId, caller), name);
    return NextResponse.json({ ok: true, setup }, { headers: { "Cache-Control": "no-store" } });
  }, "/api/skills/setup");
}

/** Only this authenticated manager decision can publish a model-authored draft. */
export async function POST(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    const body = await request.json().catch(() => null);
    if (!body || typeof body.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(body.name)
      || typeof body.proposalId !== "string" || !/^[a-f0-9]{64}$/u.test(body.proposalId)
      || !["approve", "reject"].includes(body.decision)) {
      return NextResponse.json({ ok: false, error: "invalid_proposal_decision" }, { status: 400 });
    }
    try {
      const result = await decideSkillProposal(orgId, body.name, body.proposalId, body.decision);
      if (result.saved) {
        await runSkillProviderPreparation(consoleMemberOrgContext(orgId, caller), { name: body.name, revision: result.revision }).catch(() => undefined);
      }
      return NextResponse.json({ ok: true, ...result }, { headers: { "Cache-Control": "no-store" } });
    } catch (cause) {
      if (cause instanceof OrgConfigConflictError) return NextResponse.json({ ok: false, error: "stale_proposal" }, { status: 409 });
      if (cause instanceof OrgConfigError) return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
      throw cause;
    }
  }, "/api/skills/setup");
}
