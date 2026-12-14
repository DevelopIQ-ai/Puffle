import { NextResponse } from "next/server";
import { uploadIdentityChanged } from "@/lib/upload-identity";
import { withConsoleOrg } from "@/lib/server/console";
import { finishDriveUpload, startDriveUpload } from "@/lib/server/drives";
import { badDriveId, driveRefusal, invalidJson, isDriveIdShaped, jsonBody } from "@/lib/server/drive-responses";

/**
 * An upload happens in two calls with the bucket in between: POST claims the
 * name and the space and hands back a url signed for that one object, the
 * browser sends the bytes straight there, and PUT asks the bucket what actually
 * arrived and turns the claim into a file.
 *
 * Ten gigabytes never passes through this app, which is the point: a next.js
 * route body is not a place to put a video.
 */
export async function POST(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    if (uploadIdentityChanged(request, caller)) return NextResponse.json({ ok: false, error: "workspace_changed" }, { status: 409 });
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const body = await jsonBody(request);
    if (body === null) return invalidJson();
    try {
      const upload = await startDriveUpload(
        orgId,
        caller.userId,
        driveId,
        typeof body.name === "string" ? body.name : "",
        typeof body.size === "number" ? body.size : Number.NaN,
        typeof body.contentType === "string" ? body.contentType : ""
      );
      return NextResponse.json({ ok: true, upload });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/uploads");
}

export async function PUT(request: Request, { params }: { params: Promise<{ driveId: string }> }) {
  return withConsoleOrg(async (orgId, caller) => {
    if (uploadIdentityChanged(request, caller)) return NextResponse.json({ ok: false, error: "workspace_changed" }, { status: 409 });
    const { driveId } = await params;
    if (!isDriveIdShaped(driveId)) return badDriveId();
    const body = await jsonBody(request);
    if (body === null) return invalidJson();
    try {
      const file = await finishDriveUpload(
        orgId,
        caller.userId,
        driveId,
        typeof body.name === "string" ? body.name : ""
      );
      return NextResponse.json({ ok: true, file });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives/[driveId]/uploads");
}
