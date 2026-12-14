import { NextResponse } from "next/server";
import {
  ModelAccountError,
  useOrganizationCodexConnection
} from "@/lib/server/model-account";
import { withConsoleOrg } from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const principalId = typeof body === "object" && body !== null
      ? (body as { principalId?: unknown }).principalId
      : undefined;
    const accountKey = typeof body === "object" && body !== null
      ? (body as { account?: unknown }).account
      : undefined;
    if (typeof principalId !== "string") {
      return NextResponse.json({ ok: false, error: "connection_principal_required" }, { status: 400 });
    }

    const members = await organizationMembers(caller, { fresh: true });
    if (!members.some((member) => member.userId === principalId)) {
      return NextResponse.json({ ok: false, error: "connection_member_not_found" }, { status: 404 });
    }

    try {
      const account = await useOrganizationCodexConnection(orgId, caller.userId, principalId, accountKey);
      return NextResponse.json({ ok: true, account });
    } catch (cause) {
      if (cause instanceof ModelAccountError) {
        return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
      }
      throw cause;
    }
  }, "/api/model-account/use");
}
