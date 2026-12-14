import { NextResponse } from "next/server";
import { authProvider } from "../../../../../../agent/lib/auth-provider";
import { withConsoleOrgAdmin } from "@/lib/server/console";
import { OrgDirectoryError, orgDirectory, removeMember } from "@/lib/server/organization";

/**
 * Removes a member from the caller's own org. Admin only, and the org is taken
 * from verified auth, so this can only ever remove somebody from the org the
 * caller is signed in to. Their personal tenant is untouched. Existing chats
 * in the shared tenant remain attributed to them as a former member.
 */
export async function DELETE(request: Request) {
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    const userId = new URL(request.url).searchParams.get("userId");
    if (userId === null || !(authProvider() === "selfhost" ? /^[a-zA-Z0-9_-]{1,128}$/ : /^user_[a-zA-Z0-9]{1,64}$/).test(userId)) {
      return NextResponse.json({ ok: false, error: "bad_user_id" }, { status: 400 });
    }
    if (authProvider() === "selfhost") return (await import("@/lib/server/selfhost/organization")).selfhostRemove(caller, userId);
    try {
      await removeMember(caller, userId);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      if (cause instanceof OrgDirectoryError) {
        return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
      }
      throw cause;
    }
  }, "/api/organization/members");
}
