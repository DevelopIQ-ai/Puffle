import { NextResponse } from "next/server";
import { getOrganizationModelAccount, ModelAccountError, selectPersonalCodexModel } from "@/lib/server/model-account";
import { withConsoleOrg } from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const model = typeof body === "object" && body !== null ? (body as { model?: unknown }).model : undefined;
    if (typeof model !== "string") {
      return NextResponse.json({ ok: false, error: "model_required" }, { status: 400 });
    }
    try {
      const members = await organizationMembers(caller, { fresh: true });
      await selectPersonalCodexModel(orgId, caller.userId, model, members);
      const account = await getOrganizationModelAccount(orgId, caller.userId, members);
      return NextResponse.json({ ok: true, account });
    } catch (cause) {
      if (cause instanceof ModelAccountError) {
        return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
      }
      throw cause;
    }
  }, "/api/model-account/model");
}
