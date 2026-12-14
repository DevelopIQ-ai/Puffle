import { NextResponse } from "next/server";

import { withConsoleOrg } from "@/lib/server/console";
import {
  completeMemberOnboardingStep,
  isMemberOnboardingStep,
  memberOnboardingProgress
} from "@/lib/server/member-onboarding";

export async function GET() {
  return withConsoleOrg(async (_orgId, caller) =>
    NextResponse.json({ ok: true, onboarding: await memberOnboardingProgress(caller) }), "/api/onboarding"
  );
}

export async function POST(request: Request) {
  return withConsoleOrg(async (_orgId, caller) => {
    const body = await request.json().catch(() => null) as { step?: unknown } | null;
    if (!isMemberOnboardingStep(body?.step)) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    return NextResponse.json({
      ok: true,
      onboarding: await completeMemberOnboardingStep(caller, body.step)
    });
  }, "/api/onboarding");
}
