import { z } from "zod";
import { createEnvVariables, listEnvVariables } from "../../../../../agent/lib/org-env-variables";
import { canManageOrgConfig, withConsoleOrg } from "@/lib/server/console";
import { envVariableActor, envVariableFailure, envVariableResponse } from "@/lib/server/env-variables";

const createInput = z.object({
  variables: z.array(z.object({
    scope: z.enum(["organization", "personal"]),
    name: z.string(),
    value: z.string(),
    allowedHost: z.string().optional(),
    onComputer: z.boolean().optional()
  }).strict()).min(1)
}).strict();

/**
 * The workspace's environment variables. Every member sees the organization's
 * names and their own personal ones; nobody is ever sent a value.
 * Only admins may add to the organization's list, and anyone may add their own.
 */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const actor = envVariableActor(caller);
    const variables = await listEnvVariables(orgId, actor);
    const canManage = canManageOrgConfig(caller);
    return envVariableResponse({
      ok: true,
      ...variables,
      canManage,
      readOnlyReason: canManage ? undefined : "insufficient_permissions"
    });
  }, "/api/env-variables");
}

/** Adds one variable, or several at once from a bulk add; all are saved or none are. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = createInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return envVariableResponse({ ok: false, error: "invalid_variables" }, 400);
    try {
      const created = await createEnvVariables(orgId, envVariableActor(caller), parsed.data.variables);
      return envVariableResponse({ ok: true, variables: created });
    } catch (cause) {
      return envVariableFailure(cause);
    }
  }, "/api/env-variables");
}
