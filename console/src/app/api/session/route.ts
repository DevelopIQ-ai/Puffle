import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";

/**
 * Who the caller is, and the org their eve state lives under. Clerk owns the
 * session itself: signing in and out happens through clerk's own components, so
 * there is nothing to POST or DELETE here. Reading this is also what provisions
 * a new user's org on their first request.
 */
export async function GET() {
  const response = await withConsoleOrg(async (orgId) =>
    NextResponse.json({
      ok: true,
      authenticated: true,
      reason: "authenticated",
      orgId
    }), "/api/session"
  );
  if (response.status === 401
    || (response.status === 403 && (await response.clone().json()).error === "no_organization")) {
    return NextResponse.json({
      ok: true,
      authenticated: false,
      reason: "no_session",
      orgId: null
    });
  }
  return response;
}
