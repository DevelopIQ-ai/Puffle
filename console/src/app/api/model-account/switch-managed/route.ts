import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { ModelAccountError, switchToManagedModelAccount } from "@/lib/server/model-account";

export async function POST() {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const account = await switchToManagedModelAccount(orgId, caller.userId);
      return NextResponse.json({ ok: true, account });
    } catch (cause) {
      return handleModelAccountError(cause);
    }
  }, "/api/model-account/switch-managed");
}

function handleModelAccountError(cause: unknown): Response {
  if (cause instanceof ModelAccountError) {
    return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
  }
  console.error("model account switch to managed failed", cause);
  return NextResponse.json({ ok: false, error: "model_account_failed" }, { status: 500 });
}
