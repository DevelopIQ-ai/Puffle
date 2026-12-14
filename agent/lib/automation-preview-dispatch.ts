import type { AutomationDefinitionRun } from "@puffle/memory";
import { readWebhookBody } from "./webhook-body.ts";
import { eveInternalConnection } from "./eve-internal-connection.ts";
import { gatewayAuthEnabled, gatewayPrincipalForRequest } from "./gateway-auth.ts";

export interface PreviewDispatchDependencies {
  env: NodeJS.ProcessEnv;
  authenticate(request: Request): Promise<{ orgId: string | null; userId: string } | null>;
  getRun(orgId: string, runId: string): Promise<AutomationDefinitionRun | null>;
  claim(orgId: string, automationId: string): Promise<AutomationDefinitionRun | null>;
  claimRun(orgId: string, runId: string): Promise<AutomationDefinitionRun | null>;
  dispatch(run: AutomationDefinitionRun): Promise<void>;
  claimQueued(orgId: string): Promise<AutomationDefinitionRun[]>;
  recover(orgId: string): Promise<void>;
  /** Preview has no minute cron; a signed-in member's tab runs its tick for the workspace. */
  tick?(orgId: string): Promise<void>;
}

/**
 * Starts admitted work now instead of on the next minute tick. A trusted
 * worker (the deployment's gateway bearer plus its org) may wake a tenant's
 * queue in any environment: a queued run starts its agent's next occurrence,
 * and a finished run hands off to the next one queued behind it. Claims are
 * the scheduler's own, so this and the minute tick can never start a run
 * twice. Owner browser dispatch remains Preview-only.
 */
export async function handleAutomationPreviewDispatch(request: Request, deps: PreviewDispatchDependencies): Promise<Response> {
  const preview = deps.env.VERCEL_ENV === "preview";
  const workerPrincipal = gatewayPrincipalForRequest(request, preview ? { ...deps.env, PUFFLE_ENABLE_GATEWAY_AUTH: "1" } : deps.env);
  const worker = workerPrincipal !== null;
  if (!preview && !worker) {
    return Response.json({ ok: false }, { status: 404 });
  }
  const tickRequest = preview && !worker && new URL(request.url).searchParams.get("tick") === "1";
  if (preview) {
    const url = new URL(request.url);
    // A tick reaches the same tenant through the slot's stable alias as well
    // as the deployment's own address; both must be the page's own origin.
    if (url.protocol !== "https:" || (!tickRequest && !url.hostname.endsWith(".vercel.app")) || request.headers.get("origin") !== url.origin) {
      return Response.json({ ok: false }, { status: 403 });
    }
  }
  const caller = workerPrincipal ? { orgId: String(workerPrincipal.attributes.orgId), userId: null } : await deps.authenticate(request);
  if (!caller) return Response.json({ ok: false }, { status: 401 });
  if (!caller.orgId) return Response.json({ ok: false }, { status: 403 });
  if (preview) {
    const previewTenantId = deps.env.PUFFLE_PREVIEW_TENANT_ID;
    if (!previewTenantId || caller.orgId !== previewTenantId) return Response.json({ ok: false }, { status: 403 });
  }
  // Vercel runs crons only for production, so a Preview's schedules, wait
  // deadlines and delivery retries would never advance. A signed-in member of
  // the Preview's own workspace may run the minute tick for that workspace.
  if (tickRequest) {
    if (!deps.tick) return Response.json({ ok: false }, { status: 404 });
    await deps.tick(caller.orgId);
    return Response.json({ ok: true }, { status: 202 });
  }
  const body = await readWebhookBody(request, 1024);
  if (!body.ok) return Response.json({ ok: false }, { status: 400 });
  let runId: string;
  try {
    const input = JSON.parse(body.rawBody.toString("utf8"));
    if (!input || Object.keys(input).length !== 1 || typeof input.runId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.runId)) throw new Error("invalid run");
    runId = input.runId;
  } catch { return Response.json({ ok: false }, { status: 400 }); }
  const run = await deps.getRun(caller.orgId, runId);
  if (!run || run.orgId !== caller.orgId) {
    return Response.json({ ok: false }, { status: 404 });
  }
  if (worker) {
    // A newly admitted occurrence starts its agent's queue now. A running one
    // is already being worked; its terminal event wakes the queue again.
    if (run.status === "running") return Response.json({ ok: false }, { status: 409 });
    await deps.recover(caller.orgId);
    if (run.status === "queued") {
      const claimed = await deps.claim(caller.orgId, run.automationId);
      if (!claimed) return Response.json({ ok: false }, { status: 409 });
      await deps.dispatch(claimed);
      return Response.json({ ok: true }, { status: 202 });
    }
    // A terminal turn wakes the existing durable queue. Busy mentions stay
    // queued until this point; no second task or repair attempt is created.
    // Preview has no minute tick, so it drains the tenant; elsewhere the tick
    // still covers other agents and only this agent's next run starts now.
    const queued = preview ? await deps.claimQueued(caller.orgId) : [await deps.claim(caller.orgId, run.automationId)].filter(
      (candidate): candidate is AutomationDefinitionRun => candidate !== null);
    await Promise.all(queued.map(candidate => deps.dispatch(candidate)));
    return Response.json({ ok: true }, { status: 202 });
  }
  const payload = run.occurrence?.payload as { speakerId?: unknown } | undefined;
  const invokedByCaller = run.occurrence?.source === "agent-mention" && payload?.speakerId === `clerk:${caller.userId}`;
  if (run.definition.owner.principalId !== caller.userId && !invokedByCaller) return Response.json({ ok: false }, { status: 404 });
  if (run.status !== "queued") return Response.json({ ok: false }, { status: 409 });
  const manual = run.occurrence?.source === "manual";
  if (manual && run.occurrence.event !== "run_now") return Response.json({ ok: false }, { status: 409 });
  await deps.recover(caller.orgId);
  const claimed = manual
    ? await deps.claimRun(caller.orgId, runId)
    : await deps.claim(caller.orgId, run.automationId);
  if (!claimed) return Response.json({ ok: false }, { status: 409 });
  await deps.dispatch(claimed);
  return Response.json({ ok: true, runId }, { status: 202 });
}

/**
 * Wakes a tenant's agent queue for one run: after it is admitted, or after it
 * finishes. Preview has no cron tick, so a failed wake there is an error.
 * Elsewhere the minute tick still dispatches the run, so an unconfigured or
 * failed wake only costs latency and is never raised into the caller.
 */
const disabledWakeReasons = new Set<string>();

export async function wakeAutomationQueue(
  orgId: string | null,
  runId: string | null,
  env: NodeJS.ProcessEnv = process.env,
  send: typeof fetch = fetch
): Promise<void> {
  if (!orgId || !runId) return;
  if (env.VERCEL_ENV === "preview") {
    if (orgId !== env.PUFFLE_PREVIEW_TENANT_ID) return;
    const connection = eveInternalConnection(env);
    if (!connection || !/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(connection.host)) throw new Error("Preview queue dispatcher is unavailable");
    const result = await sendWake(connection, orgId, runId, send);
    if (!result.ok && result.status !== 409) throw new Error("Preview queue dispatch failed");
    return;
  }
  if (!gatewayAuthEnabled(env)) {
    if (env.NODE_ENV === "production") {
      const reason = env.PUFFLE_GATEWAY_TOKEN ? "gateway_auth_disabled" : "gateway_token_unavailable";
      if (!disabledWakeReasons.has(reason)) {
        disabledWakeReasons.add(reason);
        console.warn("agent_queue_wake_disabled", { reason });
      }
    }
    return;
  }
  const connection = eveInternalConnection(env);
  if (!connection) return;
  try {
    const result = await sendWake(connection, orgId, runId, send);
    if (!result.ok && result.status !== 409) console.warn("agent_queue_wake_failed", { status: result.status });
  } catch {
    console.warn("agent_queue_wake_failed", { reason: "unavailable" });
  }
}

function sendWake(connection: { host: string; bearer: string }, orgId: string, runId: string, send: typeof fetch): Promise<Response> {
  return send(`${connection.host}/eve/v1/automations/preview-dispatch`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
    headers: { authorization: `Bearer ${connection.bearer}`, origin: connection.host, "x-puffle-org": orgId, "content-type": "application/json" },
    body: JSON.stringify({ runId })
  });
}
