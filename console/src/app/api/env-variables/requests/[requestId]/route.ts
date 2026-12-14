import { z } from "zod";
import { fulfillSecretRequest, secretRequestState } from "../../../../../../../agent/lib/secret-requests";
import { canManageOrgConfig, withConsoleOrg } from "@/lib/server/console";
import { envVariableActor, envVariableFailure, envVariableResponse } from "@/lib/server/env-variables";

type Context = { params: Promise<{ requestId: string }> };

const answerInput = z.object({
  scope: z.enum(["organization", "personal"]),
  allowedHost: z.string().max(300),
  values: z.record(z.string(), z.string())
}).strict();

/**
 * A secret Puffle asked for in chat. Only the member whose turn asked may read
 * or answer it; to anyone else it does not exist. The answer is saved straight
 * into the environment variables and never echoed back.
 */
export async function GET(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const state = await secretRequestState(orgId, caller.userId, (await context.params).requestId);
    if (state === null) return envVariableResponse({ ok: false, error: "not_found" }, 404);
    return envVariableResponse({ ok: true, ...state, canManage: canManageOrgConfig(caller) });
  }, "/api/env-variables/requests/[requestId]");
}

export async function POST(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = answerInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return envVariableResponse({ ok: false, error: "invalid_answer" }, 400);
    try {
      const saved = await fulfillSecretRequest(orgId, envVariableActor(caller), (await context.params).requestId, parsed.data);
      return envVariableResponse({ ok: true, ...saved });
    } catch (cause) {
      return envVariableFailure(cause);
    }
  }, "/api/env-variables/requests/[requestId]");
}
