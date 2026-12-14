import { NextResponse } from "next/server";
import { consoleSessionBearer } from "@/lib/server/auth-session";
import { withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import { ModelAccountError, reconnectModelAccount } from "@/lib/server/model-account";

export async function POST(request: Request) {
  const origin = new URL(request.url).origin;
  const sessionToken = await consoleSessionBearer();
  const body: unknown = await request.json().catch(() => null);
  const account = typeof body === "object" && body !== null ? (body as { account?: unknown }).account : undefined;
  return withConsoleOrg(async (orgId, caller: ConsoleCaller) => {
    try {
      const login = await reconnectModelAccount(orgId, caller.userId, origin, sessionToken ?? undefined, account);
      return NextResponse.json({ ok: true, login });
    } catch (cause) {
      return handleModelAccountError(cause);
    }
  }, "/api/model-account/reconnect");
}

function handleModelAccountError(cause: unknown): Response {
  if (cause instanceof ModelAccountError) {
    return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
  }
  console.error("model account reconnect failed", cause);
  return NextResponse.json({ ok: false, error: "model_account_reconnect_failed" }, { status: 500 });
}
