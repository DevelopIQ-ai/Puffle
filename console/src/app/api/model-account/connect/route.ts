import { NextResponse } from "next/server";
import { consoleSessionBearer } from "@/lib/server/auth-session";
import { withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import { ModelAccountError, startModelAccountConnect } from "@/lib/server/model-account";

export async function POST(request: Request) {
  const origin = new URL(request.url).origin;
  const sessionToken = await consoleSessionBearer();
  const body: unknown = await request.json().catch(() => null);
  const addAccount = typeof body === "object" && body !== null && (body as { addAccount?: unknown }).addAccount === true;
  return withConsoleOrg(async (orgId, caller: ConsoleCaller) => {
    try {
      const login = await startModelAccountConnect(orgId, caller.userId, origin, sessionToken ?? undefined, addAccount);
      return NextResponse.json({ ok: true, login });
    } catch (cause) {
      return handleModelAccountError(cause);
    }
  }, "/api/model-account/connect");
}

function handleModelAccountError(cause: unknown): Response {
  if (cause instanceof ModelAccountError) {
    return NextResponse.json({ ok: false, error: cause.code }, { status: cause.status });
  }
  console.error("model account connect failed", cause);
  return NextResponse.json({ ok: false, error: "model_account_connect_failed" }, { status: 500 });
}
