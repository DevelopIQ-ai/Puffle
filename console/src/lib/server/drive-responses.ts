import { NextResponse } from "next/server";
import { DriveAccessError, DriveBlobError, DriveValidationError } from "@/lib/server/drives";

/**
 * How a drive route answers a refusal. Access and validity are told apart for
 * the browser's sake, and neither message says whether a drive the caller was
 * never given exists: the store answers both cases the same way.
 */
export function driveRefusal(cause: unknown): Response {
  if (cause instanceof DriveAccessError) {
    return NextResponse.json({ ok: false, error: "forbidden", reason: cause.message }, { status: 403 });
  }
  if (cause instanceof DriveValidationError) {
    return NextResponse.json({ ok: false, error: "invalid_drive", reason: cause.message }, { status: 400 });
  }
  // A deployment with no bucket cannot hold a file, and says that rather than
  // failing in a way that reads as the file's fault.
  if (cause instanceof DriveBlobError) {
    return NextResponse.json({ ok: false, error: "drive_storage", reason: cause.message }, { status: 503 });
  }
  throw cause;
}

/** Drive ids are uuids this deployment minted, so anything else names nothing. */
export function isDriveIdShaped(driveId: string): boolean {
  return /^[0-9a-fA-F-]{36}$/.test(driveId);
}

export function badDriveId(): Response {
  return NextResponse.json({ ok: false, error: "bad_drive_id" }, { status: 400 });
}

export async function jsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function invalidJson(): Response {
  return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
}
