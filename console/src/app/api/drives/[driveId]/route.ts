import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { deleteDrive, getDrive, renameDrive } from "@/lib/server/drives";
import { badDriveId, driveRefusal, invalidJson, isDriveIdShaped, jsonBody } from "@/lib/server/drive-responses";

/**
 * One drive. Every read and write here is keyed by the signed-in org and the
 * signed-in member, so a drive id guessed from somebody else's list names
 * nothing: a drive that was never shared answers the same as one that is not
 * there.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const drive = await getDrive(orgId, caller.userId, driveId);
    if (drive === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    return NextResponse.json({ ok: true, drive });
  }, "/api/drives/[driveId]");
}

export async function PATCH(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const body = await jsonBody(request);
    if (body === null) return invalidJson();
    try {
      const drive = await renameDrive(
        orgId,
        caller.userId,
        driveId,
        typeof body.name === "string" ? body.name : ""
      );
      return NextResponse.json({ ok: true, drive });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]");
}

/** Closes a drive and forgets its files. Only its owner can. */
export async function DELETE(_request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    try {
      await deleteDrive(orgId, caller.userId, driveId);
      return NextResponse.json({ ok: true });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]");
}
