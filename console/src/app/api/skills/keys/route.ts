import { NextResponse } from "next/server";
import { clearSkillProviderCredential, saveSkillProviderCredential } from "../../../../../../agent/lib/skill-provider-preparation";
import { withConsoleOrg } from "@/lib/server/console";
import { consoleMemberOrgContext } from "@/lib/server/connections";

const namePattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const integrationPattern = /^[a-z][a-z0-9_-]{0,127}$/u;

function parse(body: unknown): { name: string; integration: string; fields: Record<string, string>; formId?: string; operations?: string[] } | null {
  const value = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const fields = value?.fields && typeof value.fields === "object" && !Array.isArray(value.fields)
    ? value.fields as Record<string, unknown> : {};
  if (!value || typeof value.name !== "string" || !namePattern.test(value.name)
    || typeof value.integration !== "string" || !integrationPattern.test(value.integration)
    || !Object.values(fields).every(entry => typeof entry === "string")
    || (value.formId !== undefined && (typeof value.formId !== "string" || !/^[a-f0-9]{64}$/u.test(value.formId)))
    || (value.operations !== undefined && (!Array.isArray(value.operations) || value.operations.length > 80
      || !value.operations.every(entry => typeof entry === "string" && entry.length <= 128)))) return null;
  return { name: value.name, integration: value.integration, fields: fields as Record<string, string>,
    ...(typeof value.formId === "string" ? { formId: value.formId } : {}),
    ...(Array.isArray(value.operations) ? { operations: value.operations as string[] } : {}) };
}

/** A workspace manager saves the API key a verified skill provider form asks
 * for. The key is sealed into the tenant credential store here; this route
 * only reports whether the save was accepted, never the key itself. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const input = parse(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ ok: false, error: "credential_fields_required" }, { status: 400 });
    const result = await saveSkillProviderCredential(consoleMemberOrgContext(orgId, caller), input);
    return NextResponse.json(result.ok ? { ok: true } : { ok: false, error: result.code }, { headers: { "Cache-Control": "no-store" } });
  }, "/api/skills/keys");
}

export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const input = parse(await request.json().catch(() => null));
    if (!input) return NextResponse.json({ ok: false, error: "credential_fields_required" }, { status: 400 });
    const result = await clearSkillProviderCredential(consoleMemberOrgContext(orgId, caller), input);
    return NextResponse.json(result.ok ? { ok: true } : { ok: false, error: result.code }, { headers: { "Cache-Control": "no-store" } });
  }, "/api/skills/keys");
}
