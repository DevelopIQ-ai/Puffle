import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { listDriveMembers, shareDrive, unshareDrive } from "@/lib/server/drives";
import { organizationMembers } from "@/lib/server/organization";
import { badDriveId, driveRefusal, invalidJson, isDriveIdShaped, jsonBody } from "@/lib/server/drive-responses";

/**
 * Who a drive is shared with. A grant is written by clerk user id rather than by
 * name, so renaming somebody does not move their access, and only the drive's
 * owner may write one: the caller is the signed-in member, and the member in the
 * body is who the grant is for.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    try {
      return NextResponse.json({ ok: true, members: await listDriveMembers(orgId, caller.userId, driveId) });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/members");
}

export async function POST(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const body = await jsonBody(request);
    if (body === null) return invalidJson();
    if (body.role !== "viewer" && body.role !== "editor") {
      return NextResponse.json({ ok: false, error: "bad_role" }, { status: 400 });
    }
    const target = typeof body.memberId === "string" ? body.memberId : "";
    // A grant is only meaningful for somebody in this organization, and writing
    // one for an outside id would be a share nobody could see and nobody could
    // account for, so the roster decides whether the id is a member at all. A
    // fresh read fails closed when clerk cannot answer, which a grant needs:
    // serving a cached roster here would extend access past a removal.
    const roster = await organizationMembers(caller, { fresh: true });
    if (!roster.some((member) => member.userId === target)) {
      return NextResponse.json({ ok: false, error: "not_a_member" }, { status: 400 });
    }
    try {
      const member = await shareDrive(orgId, caller.userId, driveId, target, body.role);
      return NextResponse.json({ ok: true, member });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/members");
}

export async function DELETE(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const memberId = new URL(request.url).searchParams.get("memberId");
    if (memberId === null) return NextResponse.json({ ok: false, error: "missing_member" }, { status: 400 });
    try {
      const removed = await unshareDrive(orgId, caller.userId, driveId, memberId);
      return NextResponse.json({ ok: true, removed });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/members");
}
