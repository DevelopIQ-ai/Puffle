import { consoleSessionBearer } from "@/lib/server/auth-session";
import { NextResponse } from "next/server";
import { withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import {
  disconnectModelAccount,
  getOrganizationModelAccount,
  ModelAccountError,
  refreshModelAccount,
  withSelectedOrganizationConnectionState
} from "@/lib/server/model-account";
import { organizationMembers } from "@/lib/server/organization";
import { SavedModelChoiceUnavailableError } from "../../../../../agent/lib/model-choice";

/**
 * What the Models page and the picker show. The roster here only labels
 * teammates' accounts, so it may be a couple of minutes old; choosing or using
 * one (`model`, `use`) checks membership against Clerk live.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    try {
      const includeConnections = new URL(request.url).searchParams.get("connections") === "1";
      const account = includeConnections
        ? await getOrganizationModelAccount(orgId, caller.userId, await organizationMembers(caller))
        : await refreshModelAccount(orgId, caller.userId);
      const selectedAccount = !includeConnections &&
        account.selectedConnectionPrincipalId !== null &&
        account.selectedConnectionPrincipalId !== caller.userId
        ? await withSelectedOrganizationConnectionState(account, caller.userId, await organizationMembers(caller))
        : account;
      return NextResponse.json({ ok: true, account: selectedAccount });
    } catch (cause) {
      return handleModelAccountError(cause);
    }
  }, "/api/model-account");
}

export async function DELETE(request: Request) {
  const origin = new URL(request.url).origin;
  const sessionToken = await consoleSessionBearer();
  return withConsoleOrg(async (orgId, caller: ConsoleCaller) => {
    try {
      const account = new URL(request.url).searchParams.get("account") ?? undefined;
      await disconnectModelAccount(orgId, caller.userId, origin, sessionToken ?? undefined, account);
      return NextResponse.json({ ok: true });
    } catch (cause) {
      return handleModelAccountError(cause);
    }
  }, "/api/model-account");
}

function handleModelAccountError(cause: unknown): Response {
  if (cause instanceof SavedModelChoiceUnavailableError) {
    return NextResponse.json({ ok: false, error: "selected_model_unavailable" }, { status: 409 });
  }
  if (cause instanceof ModelAccountError) {
    return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
  }
  console.error("model account request failed", cause);
  return NextResponse.json({ ok: false, error: "model_account_failed" }, { status: 500 });
}
