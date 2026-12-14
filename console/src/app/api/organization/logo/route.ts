import { NextResponse } from "next/server";
import { withConsoleOrg, withConsoleOrgAdmin } from "@/lib/server/console";
import {
  OrgDirectoryError,
  ensureOrganizationLogo,
  orgDirectory,
  removeOrganizationLogo,
  setOrganizationLogo
} from "@/lib/server/organization";
import { parseUploadedLogo } from "@/lib/server/organization-logo";

/**
 * Asks for the caller's organization to have a logo, fetching one from the
 * founder's company site when it has none. The org comes from verified clerk
 * auth and the logo lives in Clerk, so this opens no tenant state; it answers
 * only whether a logo exists now. Any member may ask: the mark is the same to
 * everyone in the org.
 */
export async function POST() {
  return withConsoleOrg(async (_orgId, caller) => {
    try {
      return NextResponse.json({ ok: true, logo: await ensureOrganizationLogo(caller) });
    } catch (cause) {
      console.warn("organization logo unavailable", cause instanceof Error ? cause.name : "unknown_error");
      return NextResponse.json({ ok: true, logo: false });
    }
  }, "/api/organization/logo");
}

/**
 * Replaces the org's logo with one an admin uploaded, sent as base64 bytes.
 * Admin only; the org comes from verified auth. The image kind is read from
 * the bytes, so only a PNG, JPEG or WebP within the size limit is accepted.
 */
export async function PUT(request: Request) {
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const file = parseUploadedLogo(body.data);
    if (file === null) return NextResponse.json({ ok: false, error: "bad_logo" }, { status: 400 });
    try {
      await setOrganizationLogo(caller, file);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization/logo");
}

/** Removes the org's logo. Admin only; the org comes from verified auth. */
export async function DELETE() {
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    try {
      await removeOrganizationLogo(caller);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization/logo");
}

function failure(cause: unknown): NextResponse {
  if (cause instanceof OrgDirectoryError) {
    return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
  }
  throw cause;
}
