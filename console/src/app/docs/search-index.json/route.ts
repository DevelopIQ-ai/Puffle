import { docsSearchIndex } from "@/lib/docs/source";

export const dynamic = "force-static";

/** Build-time public content, with no authentication or tenant data access. */
export function GET() {
  return Response.json(docsSearchIndex());
}
