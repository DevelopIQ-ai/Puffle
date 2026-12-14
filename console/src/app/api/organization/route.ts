import { NextResponse } from "next/server";
import { authProvider } from "../../../../../agent/lib/auth-provider";
import { listTenants, singleTenantMode } from "@puffle/memory";
import { canManageOrgMembers, withConsoleOrg, withConsoleOrgAdmin, withConsolePerson } from "@/lib/server/console";
import {
  OrgDirectoryError,
  companyOrganizationForPerson,
  createOrganizationForPerson,
  deleteOrganization,
  orgDirectory,
  parseOrgName,
  renameOrganization
} from "@/lib/server/organization";

/**
 * The org as a group of people: who is in it and who has been invited. The org
 * comes from verified clerk auth, so a request cannot ask about an org the
 * caller is not signed in to. It reports membership only; workspace content is
 * served by its own tenant-scoped routes.
 *
 * Every member may read the roster. Only an admin sees pending invitations or
 * may change who is in the org.
 *
 * `?scope=person` is the one question a person with no workspace can ask: which
 * company organization, if any, their verified work address puts them in. It
 * runs the same placement as the Clerk webhook so the answer does not depend on
 * the webhook having arrived yet, and touches Clerk and the control plane's
 * domain registry only, never a tenant.
 */
export async function GET(request?: Request) {
  if (authProvider() === "selfhost") {
    const { selfhostDirectory } = await import("@/lib/server/selfhost/organization");
    return withConsoleOrg(async (_orgId, caller) => selfhostDirectory(caller), "/api/organization");
  }
  if (request !== undefined && new URL(request.url).searchParams.get("scope") === "person") {
    return withConsolePerson(async (person) =>
      NextResponse.json({
        ok: true,
        companyOrganizationId: await companyOrganizationForPerson(person),
        workspaceClaimed: singleTenantMode() && (await listTenants()).length > 0
      })
    );
  }
  // The browser's first read after an organization write skips this process's held directory.
  const fresh = request?.headers.get("x-puffle-fresh") === "1";
  return withConsoleOrg(async (_orgId, caller) => {
    const canManage = canManageOrgMembers(caller);
    try {
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, canManage, { fresh }) });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization");
}

/**
 * Creates an organization for a person who belongs to none, which is how they
 * get a workspace at all: there is no private one, because an organization is
 * what usage is billed to. This route is the only one outside `withConsoleOrg`,
 * since the caller has no workspace to open yet. After Clerk makes the new
 * organization active, its tenant is created on first use.
 */
export async function POST(request: Request) {
  if (authProvider() === "selfhost") {
    return NextResponse.json({ ok: false, error: "setup_required" }, { status: 403 });
  }
  if (typeof process.env.PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID === "string") {
    return NextResponse.json(
      { ok: false, error: "preview_organization_creation_disabled" },
      { status: 403 }
    );
  }
  return withConsolePerson(async (person) => {
    if (singleTenantMode() && (await listTenants()).length > 0) {
      return NextResponse.json({ ok: false, error: "workspace_exists" }, { status: 403 });
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const name = parseOrgName(body.name);
    if (name === null) return NextResponse.json({ ok: false, error: "bad_name" }, { status: 400 });
    try {
      return NextResponse.json({ ok: true, clerkOrgId: await createOrganizationForPerson(person, name) });
    } catch (cause) {
      return failure(cause);
    }
  });
}

/**
 * Renames the caller's own org. Admin only, and the org comes from verified
 * auth, so a request can only rename the org it is signed in to. The name
 * lives in Clerk; nothing in Puffle keeps a copy.
 */
export async function PATCH(request: Request) {
  if (authProvider() === "selfhost") {
    return NextResponse.json({ ok: false, error: "unsupported" }, { status: 403 });
  }
  return withConsoleOrgAdmin(async (_orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const name = parseOrgName(body.name);
    if (name === null) return NextResponse.json({ ok: false, error: "bad_name" }, { status: 400 });
    try {
      await renameOrganization(caller, name);
      return NextResponse.json({ ok: true, organization: await orgDirectory(caller, true) });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization");
}

/**
 * Deletes the caller's own org and erases everything it holds. Admin only,
 * refused on Preview, and only when the body carries the typed confirmation
 * `delete <org name>`. The org comes from verified auth, so a request can only
 * delete the org it is signed in to.
 */
export async function DELETE(request: Request) {
  if (authProvider() === "selfhost") {
    return NextResponse.json({ ok: false, error: "unsupported" }, { status: 403 });
  }
  if (typeof process.env.PUFFLE_PREVIEW_CLERK_ORGANIZATION_ID === "string") {
    return NextResponse.json(
      { ok: false, error: "preview_organization_deletion_disabled" },
      { status: 403 }
    );
  }
  return withConsoleOrgAdmin(async (orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    try {
      await deleteOrganization(caller, body.confirmation, orgId);
      return NextResponse.json({ ok: true });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization", { erasingWorkspace: true });
}

function failure(cause: unknown): NextResponse {
  if (cause instanceof OrgDirectoryError) {
    return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
  }
  throw cause;
}
