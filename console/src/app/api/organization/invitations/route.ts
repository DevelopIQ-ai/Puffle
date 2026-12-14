import { NextResponse } from "next/server";
import { authProvider } from "../../../../../../agent/lib/auth-provider";
import { withConsoleOrgAdmin } from "@/lib/server/console";
import {
  OrgDirectoryError,
  inviteMember,
  orgDirectory,
  parseEmail,
  parseRole,
  revokeInvitation
} from "@/lib/server/organization";

/**
 * Invitations to the caller's own org. Both handlers require an org admin, and
 * both answer with the org as it now stands so the pane shows the result of the
 * change rather than guessing at it.
 */
export async function POST(request: Request) {
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const email = parseEmail(body.email);
    if (email === null) return NextResponse.json({ ok: false, error: "bad_email" }, { status: 400 });
    const role = parseRole(body.role ?? "org:member");
    if (role === null) return NextResponse.json({ ok: false, error: "bad_role" }, { status: 400 });
    if (authProvider() === "selfhost") return (await import("@/lib/server/selfhost/organization")).selfhostInvite(caller, email, role);
    try {
      await inviteMember(caller, email, role);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      if (cause instanceof OrgDirectoryError) {
        return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
      }
      throw cause;
    }
  }, "/api/organization/invitations");
}

export async function DELETE(request: Request) {
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    const invitationId = new URL(request.url).searchParams.get("id");
    if (invitationId === null || !/^[a-zA-Z0-9_-]{1,128}$/.test(invitationId)) {
      return NextResponse.json({ ok: false, error: "bad_invitation_id" }, { status: 400 });
    }
    if (authProvider() === "selfhost") return (await import("@/lib/server/selfhost/organization")).selfhostRevoke(caller, invitationId);
    try {
      await revokeInvitation(caller, invitationId);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      if (cause instanceof OrgDirectoryError) {
        return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
      }
      throw cause;
    }
  }, "/api/organization/invitations");
}
