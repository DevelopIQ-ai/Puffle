import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";

/**
 * Which deployment is serving right now. A tab's bundle was built with the
 * commit that was live when it loaded, so comparing that baked-in commit
 * against this answer is how a long-lived tab learns it is running stale code.
 */
export async function GET(request: Request) {
  return withConsoleOrg(
    async orgId => {
      if (new URL(request.url).searchParams.get("probe") === "automation-admission") {
        const { automationAdmissionRuntimeEvidence } = await import("../../../../../agent/lib/automation-admission-probe.ts");
        const evidence = automationAdmissionRuntimeEvidence(orgId);
        return NextResponse.json(evidence ?? { ok: false }, { status: evidence === null ? 503 : 200, headers: { "Cache-Control": "no-store" } });
      }
      return NextResponse.json(
        {
          commit: process.env.VERCEL_GIT_COMMIT_SHA ?? "local",
          environment: process.env.VERCEL_ENV ?? "development"
        },
        { headers: { "Cache-Control": "no-store" } }
      );
    },
    "/api/version"
  );
}
