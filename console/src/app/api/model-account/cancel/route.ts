import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { cancelModelAccountConnect, ModelAccountError } from "@/lib/server/model-account";

export async function POST() {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      return NextResponse.json({ ok: true, account: await cancelModelAccountConnect(orgId, caller.userId) });
    } catch (cause) {
      if (cause instanceof ModelAccountError) {
        return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
      }
      console.error("model account cancel failed", cause);
      return NextResponse.json({ ok: false, error: "model_account_cancel_failed" }, { status: 500 });
    }
  }, "/api/model-account/cancel");
}
