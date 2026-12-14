import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { ensureProfilePicture } from "@/lib/server/organization";

/**
 * Asks for the caller to have a picture, fetched from the Google or Microsoft
 * account they signed in with when Clerk holds none. The person comes from
 * verified clerk auth and the picture lives in Clerk, so this opens no tenant
 * state and touches nobody else's account; it answers only whether a picture
 * exists now.
 */
export async function POST() {
  return withConsoleOrg(async (_orgId, caller) => {
    try {
      return NextResponse.json({
        ok: true,
        picture: await ensureProfilePicture(caller.userId),
      });
    } catch (cause) {
      console.warn(
        "profile picture unavailable",
        cause instanceof Error ? cause.name : "unknown_error",
      );
      return NextResponse.json({ ok: true, picture: false });
    }
  }, "/api/organization/picture");
}
