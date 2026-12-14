import { authProvider } from "../../../../../agent/lib/auth-provider";
import { withConsoleOrg } from "@/lib/server/console";
import { consoleSessionBearer } from "@/lib/server/auth-session";

/** A signed-in member can obtain a short-lived, purpose-bound runtime bearer. */
export async function GET(): Promise<Response> {
  if (authProvider() !== "selfhost") return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  return withConsoleOrg(async (_orgId, caller) => {
    const token = await consoleSessionBearer();
    if (token === null) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    return Response.json({ ok: true, token, userId: caller.userId, orgId: caller.clerkOrgId },
      { headers: { "cache-control": "no-store", vary: "Cookie" } });
  }, "/api/session-bearer");
}
