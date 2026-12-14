import { oauthClientMetadata } from "../../../../../agent/lib/oauth-client-metadata.ts";

// Providers fetch this public document before accepting our OAuth client ID.
export function GET() {
  const metadata = oauthClientMetadata();
  if (metadata === null) return new Response(null, { status: 404 });
  return Response.json(metadata, {
    headers: { "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" }
  });
}
