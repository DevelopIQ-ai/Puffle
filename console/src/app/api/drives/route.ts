import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { createSharedDrive, listDrives } from "@/lib/server/drives";
import { driveRefusal, invalidJson, jsonBody } from "@/lib/server/drive-responses";

/**
 * Drives, as the signed-in member can see them. A drive is a place files live
 * plus who may reach them, so both the list and the create take the caller's own
 * clerk user id from the verified session: an id in a request body would let one
 * member read another member's drive.
 */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) =>
    NextResponse.json({ ok: true, drives: await listDrives(orgId, caller.userId) }), "/api/drives"
  );
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await jsonBody(request);
    if (body === null) return invalidJson();
    try {
      const { drive, created } = await createSharedDrive(
        orgId,
        caller.userId,
        typeof body.name === "string" ? body.name : ""
      );
      return NextResponse.json({ ok: true, created, drive });
    } catch (cause) {
      return driveRefusal(cause);
    }
  }, "/api/drives");
}
