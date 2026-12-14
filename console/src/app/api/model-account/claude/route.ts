import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import {
  ClaudeAccountChangedError, ClaudeAccountNotFoundError, connectClaudeAccount, disconnectClaudeAccount, getClaudeAccount,
  selectClaudeAccount
} from "@/lib/server/claude-account";
import { ClaudeSubscriptionError } from "../../../../../../agent/lib/claude-subscription-model";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function GET() {
  return withConsoleOrg(async (orgId, caller) => response({ ok: true, account: await getClaudeAccount(orgId, caller.userId) }), "/api/model-account/claude");
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const fields = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
    const token = fields.token;
    if (typeof token !== "string") return response({ ok: false, error: "claude_invalid_token" }, 400);
    try {
      return response({ ok: true, account: await connectClaudeAccount(orgId, caller.userId, token, {
        addAccount: fields.addAccount === true, account: fields.account, label: fields.label
      }) });
    } catch (cause) {
      if (cause instanceof ClaudeAccountChangedError) return response({ ok: false, error: cause.code }, 409);
      if (cause instanceof ClaudeAccountNotFoundError) return response({ ok: false, error: cause.code }, 404);
      const code = cause instanceof ClaudeSubscriptionError ? cause.code : "claude_unavailable";
      const status = code === "claude_invalid_token" || code === "claude_authentication_required" ? 400
        : code === "claude_account_blocked" ? 403 : code === "claude_rate_limited" ? 429 : 503;
      return response({ ok: false, error: code }, status);
    }
  }, "/api/model-account/claude");
}

/** Picks which connected Claude account this member's Claude models use here. */
export async function PUT(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    const account = typeof body === "object" && body !== null ? (body as { account?: unknown }).account : undefined;
    try {
      return response({ ok: true, account: await selectClaudeAccount(orgId, caller.userId, account) });
    } catch (cause) {
      if (cause instanceof ClaudeAccountNotFoundError) return response({ ok: false, error: cause.code }, 404);
      throw cause;
    }
  }, "/api/model-account/claude");
}

export async function DELETE(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const account = new URL(request.url).searchParams.get("account") ?? undefined;
    try {
      return response({ ok: true, account: await disconnectClaudeAccount(orgId, caller.userId, account) });
    } catch (cause) {
      if (cause instanceof ClaudeAccountNotFoundError) return response({ ok: false, error: cause.code }, 404);
      throw cause;
    }
  }, "/api/model-account/claude");
}

function response(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "cache-control": "private, no-store" } });
}
