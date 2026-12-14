import { NextResponse } from "next/server";

import { isProductTourHintId } from "@/lib/product-tour";
import { withConsoleOrg } from "@/lib/server/console";
import { dismissProductTourHints, productTourState } from "@/lib/server/product-tour";

export async function GET() {
  return withConsoleOrg(async (_orgId, caller) =>
    NextResponse.json({ ok: true, tour: await productTourState(caller) }), "/api/tour"
  );
}

/** Closes one tip, or every tip at once when a member turns tips off. */
export async function POST(request: Request) {
  return withConsoleOrg(async (_orgId, caller) => {
    const body = await request.json().catch(() => null) as { hints?: unknown } | null;
    const hints = body?.hints;
    if (!Array.isArray(hints) || hints.length === 0 || !hints.every(isProductTourHintId)) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    return NextResponse.json({ ok: true, tour: await dismissProductTourHints(caller, hints) });
  }, "/api/tour");
}
