import { connectionErrorPayload } from "../../../../../../agent/lib/connection-errors";
import { NextResponse } from "next/server";
import { canManageOrgConfig, withConsoleOrg } from "@/lib/server/console";
import { externalInventory, saveExternalOAuthApp } from "@/lib/server/connections";
import { connectionRequestOrigin } from "@/lib/server/connection-origin";

const CONNECTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

/** Save a provider OAuth app without exposing it to chat or the browser again. */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as {
      integration?: unknown;
      clientId?: unknown;
      clientSecret?: unknown;
      scope?: unknown;
      connection?: unknown;
    };
    const integration = typeof body.integration === "string" ? body.integration : "";
    const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
    const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
    const scope = body.scope === "personal" || body.scope === "workspace" ? body.scope : null;
    const connection = typeof body.connection === "string" ? body.connection : null;
    if (
      integration === ""
      || clientId === ""
      || clientSecret === ""
      || scope === null
      || (connection !== null && !CONNECTION_NAME.test(connection))
    ) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    // The resulting OAuth client is shared org configuration even when the
    // account it mints is personal, so only an org admin may create it.
    if (!canManageOrgConfig(caller)) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    const audience = scope === "workspace"
      ? ({ shared: true } as const)
      : ({ shared: false, member: caller.userId } as const);
    const started = await saveExternalOAuthApp(
      orgId,
      integration,
      { clientId, clientSecret },
      audience,
      caller,
      connectionRequestOrigin(request),
      connection ?? undefined
    );
    if (started.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (started.status === "failed") {
      return NextResponse.json(connectionErrorPayload(started), { status: 409 });
    }
    if (started.status === "connected") {
      return NextResponse.json({
        ok: true,
        connect: started,
        external: await externalInventory(orgId, caller)
      });
    }
    if (started.status !== "sign_in") {
      return NextResponse.json({ ok: false, error: "the provider sign-in could not be started." }, { status: 409 });
    }
    return NextResponse.json({ ok: true, connect: started });
  }, "/api/connections/oauth-app");
}
