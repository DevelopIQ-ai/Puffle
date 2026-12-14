import { NextResponse } from "next/server";
import { fulfillPrivateInput, privateInputState, sessionOwnerIdentity } from "@puffle/memory";
import { chatPermission, withConsoleOrgRequest } from "@/lib/server/console";
import { browserLoginOwnerMatches } from "../../../../../agent/lib/browser-login-owner.ts";
import { reportPrivateInput } from "../../../../../agent/lib/model-led-sign-in.ts";
import { safeHost } from "../../../../../agent/lib/browser-login-telemetry.ts";

/**
 * The private card for model-led sign-in. GET says what the model asked for.
 * POST seals the value the person typed. Neither response ever carries a value,
 * and the model never calls this route.
 */
const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer" } as const;

function sessionIdFor(request: Request): string | null {
  const sessionId = new URL(request.url).searchParams.get("sessionId");
  if (sessionId === null || sessionId.length === 0 || sessionId.length > 200 || !/^[\x21-\x7e]+$/.test(sessionId)) return null;
  return sessionId;
}

export async function GET(request: Request) {
  return handle(request, "GET");
}

export async function POST(request: Request) {
  return handle(request, "POST");
}

async function handle(request: Request, method: "GET" | "POST"): Promise<Response> {
  return withConsoleOrgRequest(request, async (orgId, caller, diagnostics) => {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) {
      return NextResponse.json({ ok: false, error: "Invalid private input request." }, { status: 403, headers: HEADERS });
    }
    const sessionId = sessionIdFor(request);
    if (sessionId === null) return NextResponse.json({ ok: false, error: "Invalid private input request." }, { status: 400, headers: HEADERS });
    const permission = await chatPermission(orgId, caller, sessionId);
    if (permission !== "owner") return NextResponse.json({ ok: false, error: "read_only" }, { status: 403, headers: HEADERS });
    diagnostics.chat(sessionId, permission);
    const principalId = `clerk:${caller.userId}`;
    const identity = await sessionOwnerIdentity(sessionId);
    if (!browserLoginOwnerMatches(identity, { orgId, principalId })) {
      return NextResponse.json({ ok: false, error: "Private input ownership could not be verified." }, { status: 403, headers: HEADERS });
    }
    const { pending, ended } = await privateInputState(orgId, sessionId, principalId);
    if (method === "GET") {
      return NextResponse.json({
        ok: true,
        pending: pending === null ? null : { id: pending.id, label: pending.label, kind: pending.kind, website: safeHost(pending.origin) ?? null },
        ended: ended === null ? null : { id: ended.id, reason: ended.reason, website: safeHost(ended.origin) ?? null }
      }, { headers: HEADERS });
    }
    if (!request.headers.get("content-type")?.startsWith("application/json")) {
      return NextResponse.json({ ok: false, error: "Invalid private input request." }, { status: 400, headers: HEADERS });
    }
    const text = await request.text();
    let body: unknown;
    try { body = text.length <= 8_192 ? JSON.parse(text) : null; } catch { body = null; }
    if (body && typeof body === "object" && Object.keys(body).length === 1 && (body as { renew?: unknown }).renew === true) {
      if (ended === null) {
        return NextResponse.json({ ok: true, pending: pending === null ? null : { id: pending.id, label: pending.label, kind: pending.kind, website: safeHost(pending.origin) ?? null } }, { headers: HEADERS });
      }
      const country = process.env.VERCEL === undefined ? null : request.headers.get("x-vercel-ip-country")?.trim().toLowerCase();
      const memberCountry = typeof country === "string" && /^[a-z]{2}$/.test(country) ? country : null;
      let renewed: { id: string; label: string; kind: "text" | "secret"; origin: string } | null = null;
      try {
        const { renewPrivateInputCard } = await import("../../../../../agent/lib/private-input-renewal.ts");
        renewed = await renewPrivateInputCard({ orgId, sessionId, principalId, endedId: ended.id, memberCountry });
      } catch { renewed = null; }
      reportPrivateInput({ orgId, sessionId, memberId: principalId, step: renewed === null ? "renew_refused" : "renewed", ...(renewed === null ? {} : { kind: renewed.kind }), origin: renewed?.origin ?? "" });
      if (renewed === null) return NextResponse.json({ ok: false, error: "Could not bring the card back. Ask puffle for a new card." }, { status: 409, headers: HEADERS });
      return NextResponse.json({ ok: true, pending: { id: renewed.id, label: renewed.label, kind: renewed.kind, website: safeHost(renewed.origin) ?? null } }, { headers: HEADERS });
    }
    const { requestId, value } = (body ?? {}) as { requestId?: unknown; value?: unknown };
    if (!body || typeof body !== "object" || Object.keys(body).some(key => !["requestId", "value"].includes(key))
      || typeof requestId !== "string" || typeof value !== "string") {
      return NextResponse.json({ ok: false, error: "Invalid private input request." }, { status: 400, headers: HEADERS });
    }
    // Only the request the model asked for most recently can be filled.
    const saved = pending !== null && pending.id === requestId && await fulfillPrivateInput(orgId, sessionId, principalId, requestId, value);
    reportPrivateInput({ orgId, sessionId, memberId: principalId, step: saved ? "submitted" : "submit_refused",
      ...(pending === null ? {} : { kind: pending.kind, origin: pending.origin }) });
    if (!saved) return NextResponse.json({ ok: false, error: "Could not save that value. Ask puffle for a new card." }, { status: 409, headers: HEADERS });
    return NextResponse.json({ ok: true }, { headers: HEADERS });
  }, "/api/private-input");
}
