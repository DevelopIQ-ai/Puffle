import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Webhook } from "svix";
import {
  admitAutomationDefinitionWebhookOccurrence,
  automationGitHubWebhookEvent,
  getActiveAutomationDefinitionWebhookEndpoint,
  getActiveAutomationDefinitionWebhookEndpointForAutomation,
  publishAutomationWebhookRoute,
  open,
  resolveAutomationWebhookRoute,
  withTenant,
  type AutomationDefinitionWebhookEndpoint,
  type AutomationWebhookRoute,
  type NormalizedAutomationOccurrence,
  type Tenant
} from "@puffle/memory";
import { validateAutomationPayload } from "./automation-payload.ts";
import { directAutomationAdapters } from "./automation-definition-authoring.ts";
import { readWebhookBody } from "./webhook-body.ts";
import { captureAutomationTelemetry, type AutomationTelemetryInput } from "./automation-telemetry.ts";

export const AUTOMATION_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
export const AUTOMATION_WEBHOOK_REPLAY_SECONDS = 5 * 60;

type ResolvedRoute = AutomationWebhookRoute & { tenant: Tenant };
export interface AutomationWebhookDependencies {
  resolveRoute(publicRouteId: string): Promise<ResolvedRoute | null>;
  inTenant(tenant: Tenant, work: () => Promise<unknown>): Promise<unknown>;
  endpoint(input: { orgId: string; endpointId: string; generation: number }): Promise<AutomationDefinitionWebhookEndpoint | null>;
  /** Reconcile only the same active endpoint after a signing publication failed. */
  reconcileRoute?(route: ResolvedRoute): Promise<boolean>;
  openSecret(sealed: string): string;
  admit(input: { orgId: string; endpointId: string; generation: number; occurrence: NormalizedAutomationOccurrence; rawPayload: unknown }): ReturnType<typeof admitAutomationDefinitionWebhookOccurrence>;
  now(): Date;
  observe?(input: AutomationTelemetryInput): void;
  /** Called once a new occurrence is admitted, so its run can start now instead of on the minute tick. */
  accepted?(orgId: string, runId: string): void;
}

export const automationWebhookDependencies: AutomationWebhookDependencies = {
  resolveRoute: resolveAutomationWebhookRoute,
  inTenant: withTenant,
  endpoint: getActiveAutomationDefinitionWebhookEndpoint,
  reconcileRoute: async route => {
    if (!route.automationId) return false;
    const current = await getActiveAutomationDefinitionWebhookEndpointForAutomation(route.tenantId, route.automationId);
    if (!current || current.orgId !== route.tenantId || current.endpointId !== route.endpointId
      || current.publicRouteId !== route.publicRouteId || current.generation <= route.generation) return false;
    await publishAutomationWebhookRoute({ publicRouteId: current.publicRouteId, tenantId: current.orgId,
      automationId: current.automationId, endpointId: current.endpointId, generation: current.generation });
    return true;
  },
  openSecret: open,
  admit: input => admitAutomationDefinitionWebhookOccurrence(input, directAutomationAdapters),
  now: () => new Date()
};

export function webhookSignature(secret: string, routeId: string, timestamp: string, deliveryId: string, rawBody: Uint8Array): string {
  return createHmac("sha256", secret).update(routeId).update(".").update(timestamp).update(".").update(deliveryId).update(".").update(rawBody).digest("hex");
}

export async function handleAutomationWebhook(publicRouteId: string, request: Request, deps: AutomationWebhookDependencies = automationWebhookDependencies): Promise<Response> {
  let route: ResolvedRoute | null;
  try { route = await deps.resolveRoute(publicRouteId); } catch { return retryableFailure(); }
  if (!route || route.publicRouteId !== publicRouteId || route.tenantId !== route.tenant.tenantId) return hiddenFailure();
  const rawBody = await readBoundedBody(request);
  try {
    return await deps.inTenant(route.tenant, async () => {
      const endpoint = await deps.endpoint({ orgId: route.tenantId, endpointId: route.endpointId, generation: route.generation });
      if (!endpoint) {
        // A partially published signing change is temporary. The retry heals
        // its routing metadata; it never falls back to the old signing secret.
        return await deps.reconcileRoute?.(route) ? retryableFailure() : hiddenFailure();
      }
      if (endpoint.orgId !== route.tenantId || endpoint.endpointId !== route.endpointId || endpoint.generation !== route.generation || endpoint.publicRouteId !== route.publicRouteId || endpoint.state !== "active") return hiddenFailure();
      // The route id is unguessable, so a caller who reaches a live endpoint
      // already holds its address: say why a request is refused, as a sender
      // needs to fix it. Unknown and retired routes stay indistinguishable.
      if (rawBody === null) return refusal(413, "body_too_large");
      const deliveryId = !endpoint.signingRequired ? unsignedDeliveryId(request.headers)
        : verifySignedDelivery(endpoint.signatureScheme, deps.openSecret(endpoint.sealedSecret), route.publicRouteId, request.headers, rawBody, deps.now());
      if (deliveryId === null) return endpoint.signingRequired ? refusal(401, "signature_invalid") : refusal(400, "delivery_id_invalid");
      let payload: unknown;
      try { payload = JSON.parse(rawBody.toString("utf8")); } catch { return refusal(400, "payload_invalid"); }
      try { validateAutomationPayload(payload); } catch { return refusal(413, "payload_too_large"); }
      const result = await deps.admit({
        orgId: route.tenantId,
        endpointId: endpoint.endpointId,
        generation: endpoint.generation,
        rawPayload: payload,
        occurrence: {
          deliveryId: `webhook:${endpoint.endpointId}:${deliveryId}`,
          source: "webhook",
          event: providerEventName(request.headers, payload, endpoint.signatureScheme),
          occurredAt: deps.now().toISOString(),
          payload
        }
      });
      if (endpoint.signingRequired || result.kind === "accepted" || result.kind === "duplicate" || result.kind === "filtered") {
        (deps.observe ?? captureAutomationTelemetry)({
          event: "automation_trigger_evaluated",
          orgId: route.tenantId,
          automationId: endpoint.automationId,
          runId: result.kind === "accepted" ? result.run.runId : undefined,
          outcome: result.kind,
          triggerType: "webhook",
          triggerVersion: 1,
          triggerSource: "webhook",
          triggerEvent: "delivery",
          destinationCount: result.kind === "accepted" ? result.run.definition?.destinations?.length : undefined
        });
      }
      if (result.kind === "accepted") deps.accepted?.(route.tenantId, result.run.runId);
      if ((result.kind === "capacity" || result.kind === "frozen" || result.kind === "stale")) return retryableFailure();
      // An event the trigger does not start on is received, not refused: the
      // sender must not retry it, and no run or model turn is spent on it.
      if (result.kind === "filtered") return Response.json({ ok: true, started: false }, { status: 202 });
      return result.kind === "accepted" || result.kind === "duplicate" ? Response.json({ ok: true }, { status: 202 }) : refusal(409, "agent_not_accepting");
    }) as Response;
  } catch { return retryableFailure(); }
}

/**
 * The event name, so an agent that handles only some events can tell which one
 * it got. Standard Webhooks, Stripe and Linear name it in the signed body's
 * `type`, so that is what counts. GitHub's X-GitHub-Event is
 * unsigned. Derive recognizable GitHub events from the body
 * instead, including the more specific review/comment shapes. Unknown or
 * ambiguous shapes stay generic deliveries, so an event filter fails closed.
 * Unfiltered endpoints still receive them. Body deduplication alone cannot
 * protect a captured request whose first arrival has a changed event header.
 */
function providerEventName(headers: Headers, payload: unknown, scheme: AutomationDefinitionWebhookEndpoint["signatureScheme"]): string {
  const valid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(value);
  if (scheme === "standard-webhooks" || scheme === "stripe" || scheme === "linear" || scheme !== "github" && headers.has("linear-event")) {
    const signed = payload !== null && typeof payload === "object" ? (payload as { type?: unknown }).type : undefined;
    return valid(signed) ? signed : "delivery";
  }
  if (scheme === "github" || headers.has("x-github-event")) {
    return automationGitHubWebhookEvent(payload);
  }
  return "delivery";
}

function unsignedDeliveryId(headers: Headers): string | null {
  const supplied = headers.get("webhook-id") ?? headers.get("x-puffle-delivery-id");
  if (supplied === null) return randomUUID();
  const deliveryId = supplied.trim();
  return validDeliveryId(deliveryId) ? deliveryId : null;
}

function verifyWebhookDelivery(secret: string, routeId: string, headers: Headers, rawBody: Uint8Array, now: Date): string | null {
  const timestamp = headers.get("x-puffle-timestamp")?.trim();
  const deliveryId = headers.get("x-puffle-delivery-id")?.trim();
  const signature = headers.get("x-puffle-signature")?.trim();
  if (!validWebhookTimestamp(timestamp, now) || !validDeliveryId(deliveryId) || !signature) return null;
  return constantTimeHexEqual(webhookSignature(secret, routeId, timestamp, deliveryId, rawBody), signature) ? deliveryId : null;
}

/** Standard Webhooks (the scheme Svix-based senders use): webhook-id, webhook-timestamp and v1 signatures over the raw body. */
function verifyStandardWebhookDelivery(secret: string, headers: Headers, rawBody: Uint8Array): string | null {
  const id = (headers.get("webhook-id") ?? headers.get("svix-id"))?.trim();
  const timestamp = (headers.get("webhook-timestamp") ?? headers.get("svix-timestamp"))?.trim();
  const signature = (headers.get("webhook-signature") ?? headers.get("svix-signature"))?.trim();
  if (!validDeliveryId(id) || !timestamp || !signature) return null;
  try {
    // Verifies the signature and its five-minute replay window.
    new Webhook(secret).verify(Buffer.from(rawBody).toString("utf8"), { "svix-id": id, "svix-timestamp": timestamp, "svix-signature": signature });
    return id;
  } catch {
    return null;
  }
}

function verifySignedDelivery(scheme: string, secret: string, routeId: string, headers: Headers, rawBody: Uint8Array, now: Date): string | null {
  if (scheme === "standard-webhooks") return verifyStandardWebhookDelivery(secret, headers, rawBody);
  if (scheme === "github") return verifyGitHubDelivery(secret, headers, rawBody);
  if (scheme === "stripe") return verifyStripeDelivery(secret, headers, rawBody, now);
  if (scheme === "linear") return verifyLinearDelivery(secret, headers, rawBody, now);
  return verifyWebhookDelivery(secret, routeId, headers, rawBody, now);
}

function hmacHex(secret: string, ...parts: (string | Uint8Array)[]): string {
  const hmac = createHmac("sha256", secret);
  for (const part of parts) hmac.update(part);
  return hmac.digest("hex");
}

/**
 * GitHub's and Linear's signatures cover only the body; their delivery
 * headers are not signed, so a replayed request could carry a fresh one. A
 * delivery is therefore named by the signed bytes themselves: the same event
 * sent again, redelivered or replayed, is the same delivery.
 */
function signedBodyDeliveryId(rawBody: Uint8Array): string {
  return `body-${createHash("sha256").update(rawBody).digest("hex")}`;
}

/**
 * GitHub: X-Hub-Signature-256 is sha256= and the HMAC of the raw body.
 * GitHub sends no timestamp, so a replay is caught by the signed body.
 */
function verifyGitHubDelivery(secret: string, headers: Headers, rawBody: Uint8Array): string | null {
  const deliveryId = headers.get("x-github-delivery")?.trim();
  const signature = headers.get("x-hub-signature-256")?.trim();
  if (!validDeliveryId(deliveryId) || !signature?.startsWith("sha256=")) return null;
  return constantTimeHexEqual(hmacHex(secret, rawBody), signature.slice("sha256=".length)) ? signedBodyDeliveryId(rawBody) : null;
}

/** Stripe: Stripe-Signature t=<seconds>,v1=<HMAC of "t.body">, inside the replay window; the event id names the delivery. */
function verifyStripeDelivery(secret: string, headers: Headers, rawBody: Uint8Array, now: Date): string | null {
  const parts = (headers.get("stripe-signature") ?? "").split(",").map(part => part.trim().split("=") as [string, string?]);
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts.filter(([key, value]) => key === "v1" && value).map(([, value]) => value!);
  if (!validWebhookTimestamp(timestamp, now) || signatures.length === 0) return null;
  const expected = hmacHex(secret, `${timestamp}.`, rawBody);
  if (!signatures.some(signature => constantTimeHexEqual(expected, signature))) return null;
  try {
    const id = (JSON.parse(Buffer.from(rawBody).toString("utf8")) as { id?: unknown }).id;
    return typeof id === "string" && validDeliveryId(id) ? id : null;
  } catch { return null; }
}

/** Linear: Linear-Signature is the hex HMAC of the raw body; webhookTimestamp in the body must be inside the replay window. */
function verifyLinearDelivery(secret: string, headers: Headers, rawBody: Uint8Array, now: Date): string | null {
  const deliveryId = headers.get("linear-delivery")?.trim();
  const signature = headers.get("linear-signature")?.trim();
  if (!validDeliveryId(deliveryId) || !signature || !constantTimeHexEqual(hmacHex(secret, rawBody), signature)) return null;
  try {
    const sent = Number((JSON.parse(Buffer.from(rawBody).toString("utf8")) as { webhookTimestamp?: unknown }).webhookTimestamp);
    return Number.isFinite(sent) && Math.abs(now.getTime() - sent) <= AUTOMATION_WEBHOOK_REPLAY_SECONDS * 1000 ? signedBodyDeliveryId(rawBody) : null;
  } catch { return null; }
}

function validWebhookTimestamp(timestamp: string | undefined, now: Date): timestamp is string {
  if (!timestamp) return false;
  const epochSeconds = Number(timestamp);
  return Number.isSafeInteger(epochSeconds) && Math.abs(now.getTime() / 1000 - epochSeconds) <= AUTOMATION_WEBHOOK_REPLAY_SECONDS;
}

function validDeliveryId(deliveryId: string | undefined): deliveryId is string {
  return Boolean(deliveryId && deliveryId.length <= 256 && !/[.\s]/u.test(deliveryId));
}

async function readBoundedBody(request: Request): Promise<Buffer | null> {
  const body = await readWebhookBody(request, AUTOMATION_WEBHOOK_MAX_BODY_BYTES);
  return body.ok ? body.rawBody : null;
}

function constantTimeHexEqual(expected: string, supplied: string): boolean {
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(supplied, "hex");
  return left.length === 32 && right.length === left.length && timingSafeEqual(left, right);
}

function hiddenFailure(): Response { return Response.json({ ok: false }, { status: 404 }); }
function refusal(status: 400 | 401 | 409 | 413, error: string): Response { return Response.json({ ok: false, error }, { status }); }
function retryableFailure(): Response { return Response.json({ ok: false }, { status: 503, headers: { "retry-after": "60" } }); }
