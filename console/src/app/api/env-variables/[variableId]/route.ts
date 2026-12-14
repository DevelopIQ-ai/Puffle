import { z } from "zod";
import { deleteEnvVariable, updateEnvVariable } from "../../../../../../agent/lib/org-env-variables";
import { withConsoleOrg } from "@/lib/server/console";
import { envVariableActor, envVariableFailure, envVariableResponse } from "@/lib/server/env-variables";

type Context = { params: Promise<{ variableId: string }> };

const changeInput = z.object({
  name: z.string().optional(),
  value: z.string().optional(),
  allowedHost: z.string().optional(),
  onComputer: z.boolean().optional()
}).strict();

/**
 * Renames, re-hosts, puts on or takes off the computer, or replaces the value
 * of one variable. The answer is the
 * variable's metadata as it now stands, never its value.
 */
export async function PATCH(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = changeInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return envVariableResponse({ ok: false, error: "invalid_variable" }, 400);
    try {
      const id = (await context.params).variableId;
      const variable = await updateEnvVariable(orgId, envVariableActor(caller), id, parsed.data);
      return envVariableResponse({ ok: true, variable });
    } catch (cause) {
      return envVariableFailure(cause);
    }
  }, "/api/env-variables/[variableId]");
}

export async function DELETE(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      await deleteEnvVariable(orgId, envVariableActor(caller), (await context.params).variableId);
      return envVariableResponse({ ok: true });
    } catch (cause) {
      return envVariableFailure(cause);
    }
  }, "/api/env-variables/[variableId]");
}
