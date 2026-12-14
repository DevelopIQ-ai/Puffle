import { NextResponse } from "next/server";
import { uploadIdentityChanged } from "@/lib/upload-identity";
import { withConsoleOrg } from "@/lib/server/console";
import { deleteDriveFile, driveFileLink, listDriveFiles } from "@/lib/server/drives";
import { badDriveId, driveRefusal, isDriveIdShaped } from "@/lib/server/drive-responses";

/**
 * The files in one drive, and a signed link to one of them with `?name=`. A
 * file's name is a name inside its drive rather than a path in this app, and the
 * store is what decides whether the signed-in member may see it at all.
 *
 * The bytes are never proxied through here: the link points at the bucket, is
 * signed for that one object for fifteen minutes, and is minted only after the
 * member's access has been looked up.
 */
export async function GET(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const name = new URL(request.url).searchParams.get("name");
    try {
      if (name === null) {
        return NextResponse.json({ ok: true, files: await listDriveFiles(orgId, caller.userId, driveId) });
      }
      const link = await driveFileLink(orgId, caller.userId, driveId, name);
      if (link === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
      return NextResponse.json({ ok: true, file: link.file, url: link.url });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/files");
}

export async function DELETE(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    if (uploadIdentityChanged(request, caller)) return NextResponse.json({ ok: false, error: "workspace_changed" }, { status: 409 });
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const name = new URL(request.url).searchParams.get("name");
    if (name === null) return NextResponse.json({ ok: false, error: "missing_name" }, { status: 400 });
    try {
      const removed = await deleteDriveFile(orgId, caller.userId, driveId, name);
      return NextResponse.json({ ok: true, removed });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/files");
}
