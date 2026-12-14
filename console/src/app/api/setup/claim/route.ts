import { NextResponse } from "next/server";

import { withConsoleOrgManager } from "@/lib/server/console";
import {
  claimSetupReward,
  isSetupStepId,
  SetupRewardUnavailableError
} from "@/lib/server/setup";

export async function POST(request: Request) {
  return withConsoleOrgManager(async (_orgId, caller) => {
    const body = await request.json().catch(() => null) as { stepId?: unknown } | null;
    if (body === null || !isSetupStepId(body.stepId)) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    try {
      return NextResponse.json({ ok: true, setup: await claimSetupReward(caller, body.stepId) });
    } catch (cause) {
      if (cause instanceof SetupRewardUnavailableError) {
        return NextResponse.json({ ok: false, error: cause.code }, { status: 409 });
      }
      throw cause;
    }
  }, "/api/setup/claim");
}
