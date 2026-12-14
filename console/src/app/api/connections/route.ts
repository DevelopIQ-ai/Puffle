import { connectionErrorPayload } from "../../../../../agent/lib/connection-errors";
import { executorConnectionOwners } from "../../../../../agent/lib/executor-connection-owner";
import { NextResponse } from "next/server";
import { AGENT_TOOLS, canManageOrgConfig, withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import {
  connectExternalService,
  externalConnectionState,
  externalExecutorSetupState,
  externalIntegrationTools,
  removeExternalConnection,
  saveExternalToolRule,
  withConnectionOwners,
  withGitHubConnectionOwners,
  type RuleChoice
} from "@/lib/server/connections";
import { organizationMembers } from "@/lib/server/organization";
import { connectionRequestOrigin } from "@/lib/server/connection-origin";

/**
 * What Puffle can call for this org: the tools every tenant has, and the
 * services this workspace's own executor holds, with the rules over them.
 *
 * GET is a read, and a key is neither written nor returned here: a connection is
 * only ever reported as an owner and a name. PUT changes a live tool permission.
 * Members may change their own private accounts, while only administrators may
 * change shared workspace accounts. POST starts a connection from this page.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const searchParams = new URL(request.url).searchParams;
    if (searchParams.get("setup") === "executor") {
      return NextResponse.json({ ok: true, setup: await externalExecutorSetupState(orgId) });
    }
    const integration = searchParams.get("integration");
    if (integration !== null) {
      const catalog = await externalIntegrationTools(orgId, caller, integration);
      if (catalog.status === "not_configured") {
        return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
      }
      if (catalog.status === "failed") {
        return NextResponse.json(connectionErrorPayload(catalog, "read"), { status: 502 });
      }
      return NextResponse.json({ ok: true, tools: catalog.tools });
    }
    const session = request.headers.get("x-puffle-session");
    // Who added each account does not depend on the inventory, so every read
    // here starts at once and the card waits for the slowest, not the sum.
    const ownersRead = executorConnectionOwners(orgId).catch(() => []);
    const [connectionState, members] = await Promise.all([
      externalConnectionState(orgId, caller, session === null || session.length > 512 ? undefined : session),
      ownerProfiles(orgId, caller)
    ]);
    const inventory = await withConnectionOwners(orgId, connectionState.inventory, members, {
      userId: caller.userId, canManage: canManageOrgConfig(caller)
    }, ownersRead);
    return NextResponse.json({
      ok: true,
      connections: AGENT_TOOLS,
      external: inventory,
      github: await withGitHubConnectionOwners(orgId, connectionState.github, members, inventory, ownersRead),
      canManage: canManageOrgConfig(caller),
      dead: connectionState.dead
    });
  }, "/api/connections");
}

const CHOICES: RuleChoice[] = ["always", "ask", "never"];
const CONNECTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

export async function PUT(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as {
      integration?: unknown;
      tool?: unknown;
      scope?: unknown;
      choice?: unknown;
    };
    const integration = typeof body.integration === "string" ? body.integration : "";
    const tool = typeof body.tool === "string" ? body.tool : "";
    const scope = body.scope === "personal" || body.scope === "workspace" ? body.scope : null;
    const choice = CHOICES.find((candidate) => candidate === body.choice);
    if (integration === "" || tool === "" || scope === null || choice === undefined) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if (scope === "workspace" && !canManageOrgConfig(caller)) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    const saved = await saveExternalToolRule(orgId, caller, integration, tool, scope, choice);
    if (saved.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (saved.status === "failed") {
      return NextResponse.json(connectionErrorPayload(saved), { status: 409 });
    }
    // The rules and their per-account resolution are read back rather than
    // patched in the browser, so what the page shows is what Executor holds.
    const [external, catalog] = await Promise.all([
      inventoryForResponse(orgId, caller),
      externalIntegrationTools(orgId, caller, integration)
    ]);
    if (catalog.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (catalog.status === "failed") {
      return NextResponse.json(connectionErrorPayload(catalog, "read"), { status: 502 });
    }
    return NextResponse.json({ ok: true, external, tools: catalog.tools });
  }, "/api/connections");
}

/** Remove one selected account without exposing the workspace Executor. */
export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as { integration?: unknown; name?: unknown; owner?: unknown };
    const integration = typeof body.integration === "string" ? body.integration : "";
    const name = typeof body.name === "string" ? body.name : "";
    if (integration === "" || name === "") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if (body.owner !== undefined && body.owner !== "org" && body.owner !== "user") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if (body.owner === "org" && !canManageOrgConfig(caller)) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    const removed = await removeExternalConnection(orgId, integration, name, caller, canManageOrgConfig(caller), body.owner);
    if (removed.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (removed.status === "failed") {
      return NextResponse.json(connectionErrorPayload(removed), { status: 409 });
    }
    return NextResponse.json({ ok: true, external: await inventoryForResponse(orgId, caller) });
  }, "/api/connections");
}

/**
 * Starts connecting one service, so connecting is a button on this page.
 *
 * The answer is either the provider's own authorization page or the fields
 * Puffle's own form should ask for, and nothing else: the app registration and
 * the key stay in the workspace's own executor, and a browser is never sent to
 * it. A service that offers neither says so, and the page points the person at a
 * conversation instead of inventing a form.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as {
      integration?: unknown;
      scope?: unknown;
      connection?: unknown;
    };
    const integration = typeof body.integration === "string" ? body.integration : "";
    const scope = body.scope === "personal" || body.scope === "workspace" ? body.scope : null;
    const connection = typeof body.connection === "string" ? body.connection : null;
    const githubInstallationId = connection === null
      ? null
      : /^github-([A-Za-z0-9_-]{1,160})$/u.exec(connection)?.[1]
        ?? /^github([0-9]{1,160})$/u.exec(connection)?.[1] ?? null;
    const connectionName = connection !== null && integration !== "github" && CONNECTION_NAME.test(connection)
      ? connection
      : null;
    if (
      integration === ""
      || scope === null
      || (connection !== null && githubInstallationId === null && connectionName === null)
    ) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if (scope === "workspace" && !canManageOrgConfig(caller)) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    const audience = scope === "workspace"
      ? ({ shared: true } as const)
      : ({ shared: false, member: caller.userId } as const);
    const started = await connectExternalService(
      orgId,
      integration,
      audience,
      caller,
      connectionRequestOrigin(request),
      githubInstallationId ?? undefined,
      connectionName ?? undefined
    );
    if (started.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (started.status === "failed") {
      return NextResponse.json(connectionErrorPayload(started), { status: 409 });
    }
    if (started.status === "unsupported") {
      return NextResponse.json({ ok: true, connect: { status: "unsupported" } });
    }
    if (started.status === "needs_key") {
      return NextResponse.json({ ok: true, connect: { status: "needs_key", fields: started.fields } });
    }
    if (started.status === "needs_oauth_app") {
      return NextResponse.json({ ok: true, connect: { status: "needs_oauth_app", fields: started.fields } });
    }
    if (started.status === "connected") {
      return NextResponse.json({
        ok: true,
        connect: { status: "connected", account: started.account },
        external: await inventoryForResponse(orgId, caller)
      });
    }
    return NextResponse.json({ ok: true, connect: { status: "sign_in", url: started.url,
      ...(started.connectionState ? { connectionState: started.connectionState } : {}) } });
  }, "/api/connections");
}

async function inventoryForResponse(
  orgId: string,
  caller: ConsoleCaller,
  knownMembers?: Awaited<ReturnType<typeof organizationMembers>>
) {
  const [inventory, members] = await Promise.all([
    externalConnectionState(orgId, caller).then((state) => state.inventory),
    knownMembers === undefined ? ownerProfiles(orgId, caller) : Promise.resolve(knownMembers)
  ]);
  return withConnectionOwners(orgId, inventory, members, { userId: caller.userId, canManage: canManageOrgConfig(caller) });
}

async function ownerProfiles(orgId: string, caller: ConsoleCaller) {
  return organizationMembers(caller).catch(() => {
    console.error("connection owner profiles could not be loaded", { orgId });
    return [];
  });
}
