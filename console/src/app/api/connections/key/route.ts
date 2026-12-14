import { connectionErrorPayload } from "../../../../../../agent/lib/connection-errors";
import { NextResponse } from "next/server";
import { canManageOrgConfig, withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import {
  claimExternalKeyAttempt,
  externalAttemptConnectionName,
  externalInventory,
  externalKeyAttempt,
  markExternalKeyAttemptSaving,
  rememberExternalConnectionOwner,
  saveExternalKey,
  settleExternalKeyAttempt,
  withConnectionOwners
} from "@/lib/server/connections";
import { organizationMembers } from "@/lib/server/organization";

/** Enough for a key plus an account id or a region, and not a form. */
const MAX_FIELDS = 4;
const ATTEMPT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const CONNECTION_NAME = /^[A-Za-z0-9_.-]{1,64}$/u;

/** Reads whether one chat card is still pending without returning any secret. */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const attempt = new URL(request.url).searchParams.get("attempt");
    if (attempt === null) return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    const state = await externalKeyAttempt(orgId, caller, attempt);
    if (state.status === "missing") {
      return NextResponse.json(
        { ok: false, error: "not_found" },
        { status: 404, headers: { "cache-control": "no-store" } }
      );
    }
    return NextResponse.json(
      {
        ok: true,
        attempt: {
          status: state.status,
          integration: state.integration,
          displayName: state.displayName,
          ...(state.displayUrl === undefined ? {} : { displayUrl: state.displayUrl }),
          account: state.account,
          ...(state.invocationEnabled === undefined ? {} : { invocationEnabled: state.invocationEnabled }),
          canShare: canManageOrgConfig(caller),
          scope: state.connectionOwner === null
            ? null
            : state.connectionOwner === "org"
              ? "workspace"
              : "personal"
        }
      },
      { headers: { "cache-control": "no-store" } }
    );
  }, "/api/connections/key");
}

/**
 * Takes a key typed into Puffle's secure credential form and connects the service with it.
 *
 * This is why nobody is ever sent to a page of executor's to type a key: the
 * form is Puffle's whether it appears in chat or Plugins, the value goes from
 * here into the workspace's own executor
 * and nowhere else, and the answer says only what the service calls the
 * account, never a value back. The selected scope may be personal or shared,
 * but the server permits a shared account only for a workspace administrator.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = (await request.json().catch(() => ({}))) as {
      integration?: unknown;
      values?: unknown;
      scope?: unknown;
      attempt?: unknown;
      connection?: unknown;
    };
    const integration = typeof body.integration === "string" ? body.integration : "";
    const values = readValues(body.values);
    const scope = body.scope === "personal" || body.scope === "workspace" ? body.scope : null;
    const attempt = typeof body.attempt === "string" ? body.attempt : null;
    const requestedConnection = typeof body.connection === "string" ? body.connection : null;
    if (
      (integration === "" && attempt === null)
      || (attempt !== null && !ATTEMPT_ID.test(attempt))
      || (requestedConnection !== null && !CONNECTION_NAME.test(requestedConnection))
      || (attempt !== null && requestedConnection !== null)
      || values === null
      || scope === null
    ) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if (scope === "workspace" && !canManageOrgConfig(caller)) {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    let audience: { shared: true } | { shared: false; member: string } = scope === "workspace"
      ? ({ shared: true } as const)
      : ({ shared: false, member: caller.userId } as const);
    let resolvedIntegration = integration;
    let connectionName: string | null = requestedConnection;
    let connectionIdentity: string | undefined;
    let leaseToken: string | null = null;
    if (attempt !== null) {
      const requestedOwner = audience.shared ? "org" : "user";
      connectionName = await externalAttemptConnectionName(audience, attempt);
      const claimed = await claimExternalKeyAttempt(
        orgId,
        caller.userId,
        attempt,
        Object.keys(values),
        audience.shared ? "org" : "user",
        connectionName
      );
      if (claimed.status === "connected") {
        if (claimed.connectionIdentity !== undefined) {
          if (claimed.connectionOwner !== requestedOwner) {
            return NextResponse.json({ ok: false, error: "attempt_scope_mismatch" }, { status: 409 });
          }
          if (integration !== "" && integration !== claimed.integration) {
            return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
          }
          resolvedIntegration = claimed.integration ?? integration;
          connectionName = claimed.connectionName ?? null;
        }
        if (connectionName !== null) {
          await rememberExternalConnectionOwner(orgId, {
            integration: resolvedIntegration,
            owner: requestedOwner,
            name: connectionName,
            clerkUserId: caller.userId
          }).catch(() => {
            console.error("connection owner could not be recorded", { orgId, integration: resolvedIntegration });
          });
        }
        return NextResponse.json({
          ok: true,
          connect: { status: "connected", account: claimed.account },
          external: await inventoryForResponse(orgId, caller)
        });
      }
      if (claimed.status !== "claimed") {
        return NextResponse.json({ ok: false, error: `attempt_${claimed.status}` }, { status: 409 });
      }
      leaseToken = claimed.leaseToken;
      resolvedIntegration = claimed.integration;
      connectionName = claimed.connectionName;
      connectionIdentity = claimed.connectionIdentity;
      if (claimed.connectionOwner !== requestedOwner) {
        await settleExternalKeyAttempt(orgId, caller.userId, attempt, leaseToken, "retry");
        return NextResponse.json({ ok: false, error: "attempt_scope_mismatch" }, { status: 409 });
      }
      audience = claimed.connectionOwner === "org"
        ? { shared: true }
        : { shared: false, member: caller.userId };
      if (audience.shared && !canManageOrgConfig(caller)) {
        await settleExternalKeyAttempt(orgId, caller.userId, attempt, leaseToken, "retry");
        return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
      if (integration !== "" && integration !== resolvedIntegration) {
        await settleExternalKeyAttempt(orgId, caller.userId, attempt, leaseToken, "retry");
        return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
    }
    let saved;
    let writeStarted = false;
    const writeLeaseToken = leaseToken;
    try {
      saved = await saveExternalKey(
        orgId,
        caller,
        resolvedIntegration,
        values,
        audience,
        attempt === null || connectionName === null || writeLeaseToken === null
          ? connectionName === null
            ? {}
            : { connectionName, replaceExisting: true }
          : {
              connectionName,
              ...(connectionIdentity === undefined ? {} : { connectionIdentity, replaceExisting: true }),
              idempotencyKey: `puffle-key-${attempt}`,
              onPrepared: async () => {
                await markExternalKeyAttemptSaving(orgId, caller.userId, attempt, writeLeaseToken);
                writeStarted = true;
              }
            }
      );
    } catch (cause) {
      if (attempt !== null && leaseToken !== null) {
        await settleExternalKeyAttempt(
          orgId,
          caller.userId,
          attempt,
          leaseToken,
          writeStarted ? "uncertain" : "retry"
        ).catch(() => undefined);
      }
      throw cause;
    }
    if (saved.status === "not_configured") {
      if (attempt !== null && leaseToken !== null) {
        await settleExternalKeyAttempt(orgId, caller.userId, attempt, leaseToken, "retry");
      }
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (saved.status === "failed" || saved.status === "rejected" || saved.status === "outcome_unknown") {
      if (attempt !== null && leaseToken !== null) {
        await settleExternalKeyAttempt(
          orgId,
          caller.userId,
          attempt,
          leaseToken,
          saved.status === "outcome_unknown" || ("failure" in saved && saved.failure?.code === "outcome_unknown") ? "uncertain" : "retry"
        );
      }
      return NextResponse.json(connectionErrorPayload(saved), { status: 409 });
    }
    if (attempt !== null && leaseToken !== null) {
      await settleExternalKeyAttempt(orgId, caller.userId, attempt, leaseToken, "connected", saved.account);
    }
    if (connectionName !== null) {
      await rememberExternalConnectionOwner(orgId, {
        integration: resolvedIntegration,
        owner: audience.shared ? "org" : "user",
        name: connectionName,
        clerkUserId: caller.userId
      }, { saved: true }).catch(() => {
        console.error("connection owner could not be recorded", { orgId, integration: resolvedIntegration });
      });
    }
    return NextResponse.json({
      ok: true,
      connect: { status: "connected", account: saved.account, ...(saved.verification === undefined ? {} : { verification: saved.verification }) },
      external: await inventoryForResponse(orgId, caller)
    });
  }, "/api/connections/key");
}

async function inventoryForResponse(orgId: string, caller: ConsoleCaller) {
  const [inventory, members] = await Promise.all([
    externalInventory(orgId, caller),
    organizationMembers(caller).catch(() => {
      console.error("connection owner profiles could not be loaded", { orgId });
      return [];
    })
  ]);
  return withConnectionOwners(orgId, inventory, members, { userId: caller.userId, canManage: canManageOrgConfig(caller) });
}

function readValues(value: unknown): Record<string, string> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_FIELDS) return null;
  const values: Record<string, string> = {};
  for (const [name, typed] of entries) {
    if (typeof typed !== "string" || typed.trim().length === 0) return null;
    values[name] = typed.trim();
  }
  return values;
}
