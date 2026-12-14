// Self-host authenticates in each route's verified cookie or bearer scope. Replaces proxy.ts in the self-host copy.
import { NextResponse, type NextRequest } from "next/server";
import { isSeparatorOnlyPath } from "@/lib/separator-only-path";

export default function proxy(request: NextRequest) {
  // Scanner probes like `/%5C%5C%5C` otherwise resolve onto the index handler and 500.
  if (isSeparatorOnlyPath(request.nextUrl.pathname)) return new NextResponse(null, { status: 404 });
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|avatars/|eve/v1|api/computer/?$).*)"]
};
