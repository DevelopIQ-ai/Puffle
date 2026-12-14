import { authProvider } from "../../../../agent/lib/auth-provider";
import { configuredSupportEmail } from "@/lib/support-email";

export const dynamic = "force-dynamic";

// Self-host only: the operator's support address, read when the request arrives.
export function GET() {
  if (authProvider() !== "selfhost") return new Response(null, { status: 404 });
  return Response.json({ email: configuredSupportEmail(process.env.PUFFLE_SUPPORT_EMAIL) }, {
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
  });
}
