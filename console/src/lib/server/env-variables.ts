import { NextResponse } from "next/server";
import { EnvVariableError, type EnvVariableActor } from "../../../../agent/lib/org-env-variables";
import { canManageOrgConfig, type ConsoleCaller } from "./console";

/**
 * The environment variable routes' shared edges. The actor is built from the
 * verified Clerk caller only, so a request body can never name whose personal
 * variables it reads or whether it may change the organization's.
 */
export function envVariableActor(caller: ConsoleCaller): EnvVariableActor {
  return { userId: caller.userId, canManageOrganization: canManageOrgConfig(caller) };
}

/** Never cached: a list can change under the same URL a moment later. */
export function envVariableResponse(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });
}

/** A refusal the form can explain, or the original failure for anything else. */
export function envVariableFailure(cause: unknown): NextResponse {
  if (cause instanceof EnvVariableError) {
    return envVariableResponse({ ok: false, error: cause.code, name: cause.detail }, cause.status);
  }
  throw cause;
}
