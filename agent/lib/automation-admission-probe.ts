import { AUTOMATION_ADMISSION_FENCE_VERSION, getTenant } from "@puffle/memory";
import { gatewayPrincipalForRequest } from "./runtime-auth.ts";
import { requireOrgCaller } from "./org.ts";

interface ProbeDependencies {
  environment: NodeJS.ProcessEnv;
  tenant(orgId: string): Promise<{ tenantId: string; status: string } | null>;
}

/** Called only after an existing route has verified the org caller. */
export function automationAdmissionRuntimeEvidence(orgId: string, environment: NodeJS.ProcessEnv = process.env) {
  const commit = environment.VERCEL_GIT_COMMIT_SHA;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(orgId) || environment.VERCEL_ENV !== "production" || !commit || !/^[a-f0-9]{40}$/u.test(commit)) return null;
  return { ok: true, service: "puffle-console", orgId, capability: AUTOMATION_ADMISSION_FENCE_VERSION, sourceCommit: commit, environment: "production" };
}

/** An opt-in internal health probe, using the existing verified gateway path.
 * Reports compiled code only; it never initializes tenant or Executor schema.
 * The operator independently checks READY deployment, alias and frozen SQL gate. */
export async function automationAdmissionRuntimeProbe(request: Request, dependencies: ProbeDependencies = {
  environment: process.env,
  tenant: getTenant
}): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const principal = gatewayPrincipalForRequest(request, dependencies.environment);
  if (principal === null) return Response.json({ ok: false }, { status: 401, headers });
  let caller;
  try { caller = requireOrgCaller({ session: { auth: { current: principal } } }); }
  catch { return Response.json({ ok: false }, { status: 401, headers }); }
  let tenant;
  try { tenant = await dependencies.tenant(caller.orgId); }
  catch { return Response.json({ ok: false }, { status: 503, headers }); }
  if (tenant === null || tenant.tenantId !== caller.orgId || tenant.status !== "active") {
    return Response.json({ ok: false }, { status: 404, headers });
  }
  const evidence = automationAdmissionRuntimeEvidence(caller.orgId, dependencies.environment);
  return evidence === null ? Response.json({ ok: false }, { status: 503, headers }) : Response.json(evidence, { headers });
}
