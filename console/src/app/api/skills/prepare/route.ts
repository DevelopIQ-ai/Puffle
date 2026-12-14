import { NextResponse } from "next/server";
import { runSkillProviderPreparation } from "../../../../../../agent/lib/skill-provider-preparation";
import { withConsoleOrg } from "@/lib/server/console";
import { consoleMemberOrgContext } from "@/lib/server/connections";

/** A workspace manager clicks Connect, Retry, or keeps polling while a skill's
 * provider forms prepare. One bounded slice runs per call; durable claims keep
 * repeated clicks and the chat-side job from double-executing a provider. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === "string" ? body.name : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(name)) return NextResponse.json({ ok: false, error: "skill_name_required" }, { status: 400 });
    const integration = typeof body?.integration === "string" && /^[a-z][a-z0-9_-]{0,127}$/u.test(body.integration)
      ? body.integration : undefined;
    const result = await runSkillProviderPreparation(consoleMemberOrgContext(orgId, caller), { name },
      integration ? { integration } : {});
    return NextResponse.json({ ok: result.code !== "manager_required", ...result }, { headers: { "Cache-Control": "no-store" } });
  }, "/api/skills/prepare");
}
