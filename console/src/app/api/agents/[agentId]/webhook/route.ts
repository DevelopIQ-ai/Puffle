import { NextResponse } from "next/server";
import { AutomationWebhookFilterError } from "@puffle/memory";
import { z } from "zod";
import {
  AutomationDefinitionOwnershipError,
  AutomationWebhookPublicationError,
  automationDefinitionVisibleTo, getDirectAutomationDefinition, getDirectAutomationWebhookEndpoint,
  setDirectAutomationWebhookSigning
} from "../../../../../../../agent/lib/automation-definition-authoring";
import { withConsoleOrg } from "@/lib/server/console";

type Context = { params: Promise<{ agentId: string }> };
export async function GET(_request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const agentId = (await context.params).agentId;
    const definition = await getDirectAutomationDefinition(orgId, agentId);
    if (!definition
      || !automationDefinitionVisibleTo(definition, { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) {
      return NextResponse.json({ ok: true, webhook: null });
    }
    const endpoint = await getDirectAutomationWebhookEndpoint(orgId, agentId);
    return NextResponse.json({ ok: true, webhook: endpoint === null ? null : {
      endpointId: endpoint.endpointId,
      publicRouteId: endpoint.publicRouteId,
      generation: endpoint.generation,
      signatureScheme: endpoint.signatureScheme,
      signingRequired: endpoint.signingRequired
    } });
  }, "/api/agents/[agentId]/webhook");
}

const signingInput = z.object({ signingRequired: z.boolean(), secret: z.string().regex(/^[\x21-\x7e]{32,512}$/u).optional(),
  scheme: z.enum(["puffle-hmac", "standard-webhooks", "github", "stripe", "linear"]).optional() }).strict()
  .refine(input => !input.signingRequired || input.secret !== undefined, { message: "a secret is required to turn signing on" });

/** How a sender signs a delivery once signatures are required, per scheme. */
const SIGNING_RECIPES = {
  "puffle-hmac": {
    headers: ["x-puffle-timestamp", "x-puffle-delivery-id", "x-puffle-signature"],
    timestamp: "Unix seconds; deliveries more than 5 minutes old are refused.",
    deliveryId: "A unique id per event, up to 256 characters, without dots or spaces. A repeated id is treated as the same event.",
    signature: "Lowercase hex HMAC-SHA256, keyed with the secret, of the URL's last path segment, the timestamp, the delivery id and the raw body, joined with dots."
  },
  "standard-webhooks": {
    headers: ["webhook-id", "webhook-timestamp", "webhook-signature"],
    timestamp: "Unix seconds; deliveries more than 5 minutes old are refused.",
    deliveryId: "The sender's webhook-id. A repeated id is treated as the same event.",
    signature: "Standard Webhooks v1 signatures, as Svix-based senders produce them with their whsec_ secret."
  },
  github: {
    headers: ["x-hub-signature-256", "x-github-delivery"],
    timestamp: "GitHub sends none, so signed body identities are retained permanently for this endpoint.",
    deliveryId: "The signed body. GitHub does not sign X-GitHub-Delivery, so changing that header cannot bypass permanent deduplication. An identical accepted or filtered body never starts another run, even after a filter change. Legitimate events with identical bodies are also treated as repeats.",
    signature: "sha256= and the hex HMAC-SHA256 of the raw body, keyed with the webhook's secret, as GitHub sends it."
  },
  stripe: {
    headers: ["stripe-signature"],
    timestamp: "The t= value in Stripe-Signature; events more than 5 minutes old are refused.",
    deliveryId: "The event's id (evt_...). A repeated id is treated as the same event.",
    signature: "Stripe's v1 signature: hex HMAC-SHA256 of t, a dot and the raw body, keyed with the endpoint's whsec_ signing secret."
  },
  linear: {
    headers: ["linear-signature", "linear-delivery"],
    timestamp: "webhookTimestamp in the body; deliveries more than 5 minutes old are refused.",
    deliveryId: "The signed body: Linear does not sign Linear-Delivery, so a repeat with a new one is the same event.",
    signature: "Hex HMAC-SHA256 of the raw body, keyed with the webhook's signing secret, as Linear sends it."
  }
} as const;

/**
 * The owner requires (or stops requiring) signed deliveries. Turning it on
 * takes the secret the owner's sender signs with, like any credential form:
 * it is sealed and never read back. The webhook URL is unchanged, and
 * unsigned or wrongly signed deliveries are refused from then on. Posting
 * again with another secret replaces it.
 */
export async function POST(request: Request, context: Context) {
  return withConsoleOrg(async (orgId, caller) => {
    const parsed = signingInput.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid_webhook_signing" }, { status: 400 });
    try {
      const changed = await setDirectAutomationWebhookSigning({
        orgId,
        principalId: `clerk:${caller.userId}`,
        clerkUserId: caller.userId,
        clerkOrganizationId: caller.clerkOrgId
      }, { automationId: (await context.params).agentId, ...parsed.data });
      if (changed === null) return NextResponse.json({ ok: false, error: "webhook_not_found" }, { status: 404 });
      return NextResponse.json({ ok: true,
        webhook: { publicRouteId: changed.publicRouteId, generation: changed.generation, signingRequired: changed.signingRequired, signatureScheme: changed.signatureScheme },
        ...(changed.signingRequired ? { signing: SIGNING_RECIPES[changed.signatureScheme] } : {}) },
      { headers: { "cache-control": "no-store" } });
    } catch (cause) {
      if (cause instanceof AutomationWebhookPublicationError) return NextResponse.json({ ok: false, error: cause.message },
        { status: 503, headers: { "retry-after": "5" } });
      if (cause instanceof AutomationDefinitionOwnershipError) return NextResponse.json({ ok: false, error: "agent_owner_required" }, { status: 403 });
      if (cause instanceof AutomationWebhookFilterError) return NextResponse.json({ ok: false, error: cause.message }, { status: 400 });
      throw cause;
    }
  }, "/api/agents/[agentId]/webhook");
}
