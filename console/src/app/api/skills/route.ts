import { NextResponse } from "next/server";
import {
  OrgConfigConflictError,
  OrgConfigError,
  deleteOrgSkill,
  listOrgConfigHistory,
  listOrgSkills,
  restoreOrgSkill,
  rollbackOrgSkill,
  saveOrgSkill,
  setOrgSkillEnabled,
  SKILL_DESCRIPTION_LIMIT,
  SKILL_MARKDOWN_LIMIT
} from "../../../../../agent/lib/org-config";

import { canManageOrgConfig, withConsoleOrg, withConsoleOrgManager } from "@/lib/server/console";

function handleConfigError(cause: unknown): NextResponse {
  if (cause instanceof OrgConfigConflictError) {
    return NextResponse.json(
      { ok: false, error: "stale_revision", currentRevision: cause.currentRevision },
      { status: 409 }
    );
  }
  if (cause instanceof OrgConfigError) {
    return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
  }
  throw cause;
}

function parseExpectedRevision(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  return null;
}

function parseQueryExpectedRevision(params: URLSearchParams): number | null {
  const raw = params.get("expectedRevision");
  if (raw === null) return null;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return null;
  return parsed;
}

/**
 * The org's own skills, which agent/instructions/org-skills.ts advertises to
 * the model by description and the `skill` tool loads on demand. The
 * API projects each tenant's row as a virtual SKILL.md, while PostgreSQL
 * remains the durable authority.
 *
 * GET is available to every signed-in org member. PUT, POST, and DELETE
 * require an org admin or the `org:config:manage` permission.
 */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const canManage = canManageOrgConfig(caller);
    return NextResponse.json({
      ok: true,
      skills: await listOrgSkills(orgId),
      limits: { description: SKILL_DESCRIPTION_LIMIT, markdown: SKILL_MARKDOWN_LIMIT },
      canManage,
      readOnlyReason: canManage ? undefined : "insufficient_permissions"
    });
  }, "/api/skills");
}

export async function PUT(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const { slug, description, markdown, enabled } = body;
    if (typeof slug !== "string" || typeof description !== "string" || typeof markdown !== "string") {
      return NextResponse.json({ ok: false, error: "slug_description_markdown_required" }, { status: 400 });
    }
    const expectedRevision = parseExpectedRevision(body.expectedRevision);
    if (expectedRevision === null) {
      return NextResponse.json({ ok: false, error: "expected_revision_required" }, { status: 400 });
    }
    try {
      await saveOrgSkill(
        orgId,
        {
          slug,
          description,
          markdown,
          enabled: enabled === undefined ? true : enabled === true
        },
        caller.userId,
        expectedRevision
      );
    } catch (cause) {
      return handleConfigError(cause);
    }
    return NextResponse.json({ ok: true, skills: await listOrgSkills(orgId) });
  }, "/api/skills");
}

export async function DELETE(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    const url = new URL(request.url);
    const slug = url.searchParams.get("slug");
    if (slug === null) {
      return NextResponse.json({ ok: false, error: "slug_required" }, { status: 400 });
    }
    const expectedRevision = parseQueryExpectedRevision(url.searchParams);
    if (expectedRevision === null) {
      return NextResponse.json({ ok: false, error: "expected_revision_required" }, { status: 400 });
    }
    try {
      await deleteOrgSkill(orgId, slug, caller.userId, expectedRevision);
    } catch (cause) {
      return handleConfigError(cause);
    }
    return NextResponse.json({ ok: true, skills: await listOrgSkills(orgId) });
  }, "/api/skills");
}

export async function POST(request: Request) {
  return withConsoleOrgManager(async (orgId, caller) => {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const action = body.action;
    const slug = typeof body.slug === "string" ? body.slug : undefined;
    if (slug === undefined) {
      return NextResponse.json({ ok: false, error: "slug_required" }, { status: 400 });
    }
    if (action === "history") {
      const history = await listOrgConfigHistory(orgId, "skill", slug);
      return NextResponse.json({ ok: true, history });
    }
    const expectedRevision = parseExpectedRevision(body.expectedRevision);
    if (expectedRevision === null) {
      return NextResponse.json({ ok: false, error: "expected_revision_required" }, { status: 400 });
    }
    try {
      if (action === "set_enabled") {
        if (typeof body.enabled !== "boolean") return NextResponse.json({ ok: false, error: "enabled_required" }, { status: 400 });
        await setOrgSkillEnabled(orgId, slug, body.enabled, caller.userId, expectedRevision);
      } else if (action === "restore") {
        await restoreOrgSkill(orgId, slug, caller.userId, expectedRevision);
      } else if (action === "rollback") {
        const targetRevision = parseExpectedRevision(body.targetRevision);
        if (targetRevision === null) {
          return NextResponse.json({ ok: false, error: "target_revision_required" }, { status: 400 });
        }
        await rollbackOrgSkill(orgId, slug, targetRevision, caller.userId, expectedRevision);
      } else {
        return NextResponse.json({ ok: false, error: "unsupported_action" }, { status: 400 });
      }
    } catch (cause) {
      return handleConfigError(cause);
    }
    return NextResponse.json({ ok: true, skills: await listOrgSkills(orgId) });
  }, "/api/skills");
}
