import { authProvider } from "../../../../../../agent/lib/auth-provider";
import { migrateSelfhostAuth, selfhostAuth } from "@/lib/server/selfhost/auth";
import { selfhostConsoleSession } from "@/lib/server/selfhost/session";
import { selfhostOrganization } from "@puffle/memory";
import { selfhostEmailVerificationConfigured } from "@/lib/server/selfhost/email";

const ALLOWED = new Set([
  "GET /api/auth/self-host/config",
  "GET /api/auth/get-session",
  "POST /api/auth/self-host/setup",
  "POST /api/auth/self-host/register",
  "POST /api/auth/sign-in/email",
  "POST /api/auth/sign-out",
  "POST /api/auth/change-password",
  "POST /api/auth/update-user",
  "POST /api/auth/send-verification-email",
  "GET /api/auth/verify-email"
]);

/** Authentication cannot require an existing organization; no other Better Auth plugin endpoint is exposed. */
async function handle(request: Request): Promise<Response> {
  if (authProvider() !== "selfhost" || !ALLOWED.has(`${request.method} ${new URL(request.url).pathname}`)) {
    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }
  await migrateSelfhostAuth();
  const url = new URL(request.url);
  const path = url.pathname;
  const protectedPath = ["/api/auth/get-session", "/api/auth/change-password", "/api/auth/update-user", "/api/auth/send-verification-email"].includes(path);
  const session = protectedPath ? await selfhostConsoleSession(request.headers) : null;
  if (protectedPath && !session) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  if (url.pathname === "/api/auth/send-verification-email") {
    const body: unknown = await request.clone().json().catch(() => null);
    const account = await selfhostAuth().api.getSession({ headers: request.headers });
    if (!session || !account || account.user.id !== session.userId) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
    if (request.headers.get("x-puffle-expected-user") !== session.userId ||
        !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => !["email", "callbackURL"].includes(key)) ||
        !("email" in body) || body.email !== account.user.email ||
        !("callbackURL" in body) || body.callbackURL !== "/self-host/verify-email") {
      return Response.json({ ok: false, error: "invalid_verification_request" }, { status: 400 });
    }
    if (!selfhostEmailVerificationConfigured()) return Response.json({ ok: false, error: "email_not_configured" }, { status: 503 });
  }
  if (url.pathname === "/api/auth/verify-email" && url.searchParams.get("callbackURL") !== "/self-host/verify-email") {
    return Response.json({ ok: false, error: "invalid_verification_request" }, { status: 400 });
  }
  if (path === "/api/auth/update-user") {
    const body: unknown = await request.clone().json().catch(() => null);
    if (request.headers.get("x-puffle-expected-user") !== session?.userId ||
        !body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some(key => key !== "name") ||
        !("name" in body) || typeof body.name !== "string" || !body.name.trim() || body.name.length > 100) {
      return Response.json({ ok: false, error: "invalid_profile_update" }, { status: 400 });
    }
  }
  const response = await selfhostAuth().handler(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.set("vary", "Cookie");
  headers.set("referrer-policy", "no-referrer");
  if ((response.status >= 300 && response.status < 400) || !response.headers.get("content-type")?.includes("application/json")) {
    return new Response(response.body, { status: response.status, headers });
  }
  const body = await response.json() as Record<string, unknown> | null;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    delete body.token;
    if (body.session && typeof body.session === "object") {
      delete (body.session as Record<string, unknown>).token;
    }
    if (path === "/api/auth/get-session" && session) {
      const organization = await selfhostOrganization(session.orgId);
      if (!organization) return Response.json({ ok: false, error: "unauthorized" }, { status: 401, headers });
      body.organization = { id: organization.id, name: organization.name, logo: organization.logo };
    }
  }
  headers.delete("content-length");
  return Response.json(body, { status: response.status, headers });
}

export const GET = handle;
export const POST = handle;
