import { previewRunnerReadiness } from "../../../../../agent/lib/preview-readiness.ts";

export const dynamic = "force-dynamic";

export function GET() {
  const readiness = previewRunnerReadiness();
  return Response.json(readiness ?? { ok: false }, {
    status: readiness === null ? 404 : 200,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
