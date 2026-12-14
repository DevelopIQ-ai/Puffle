import { NextResponse } from "next/server";
import {
  listModelProviderKeys,
  ModelAccountError,
  removeModelProviderKey,
  saveModelProviderKey
} from "@/lib/server/model-account";
import { withConsoleOrg } from "@/lib/server/console";

/**
 * A member's own provider API keys. The key itself is write-only: it is
 * verified with the provider once, sealed into the control plane, and every
 * response after that reports only whether a key exists and what the provider
 * answered.
 */
export async function GET() {
  return withConsoleOrg(async (_orgId, caller) => {
    return response({ ok: true, keys: await listModelProviderKeys(caller.userId) });
  }, "/api/model-keys");
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const fields = typeof body === "object" && body !== null
      ? (body as { provider?: unknown; apiKey?: unknown })
      : {};
    if (typeof fields.provider !== "string" || typeof fields.apiKey !== "string") {
      return response({ ok: false, error: "provider_and_key_required" }, 400);
    }
    try {
      const key = await saveModelProviderKey(orgId, caller.userId, fields.provider, fields.apiKey);
      return response({ ok: true, key });
    } catch (cause) {
      if (cause instanceof ModelAccountError) {
        return response({ ok: false, error: cause.code }, cause.status);
      }
      throw cause;
    }
  }, "/api/model-keys");
}

export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const fields = typeof body === "object" && body !== null
      ? (body as { provider?: unknown })
      : {};
    if (typeof fields.provider !== "string") {
      return response({ ok: false, error: "provider_required" }, 400);
    }
    try {
      const key = await removeModelProviderKey(orgId, caller.userId, fields.provider);
      return response({ ok: true, key });
    } catch (cause) {
      if (cause instanceof ModelAccountError) {
        return response({ ok: false, error: cause.code }, cause.status);
      }
      throw cause;
    }
  }, "/api/model-keys");
}

function response(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });
}
