import { NextResponse } from "next/server";

export async function GET(request?: Request) {
  if (request && new URL(request.url).searchParams.get("probe") === "automation-admission") {
    const { automationAdmissionRuntimeProbe } = await import("../../../../../agent/lib/automation-admission-probe.ts");
    return automationAdmissionRuntimeProbe(request);
  }
  return NextResponse.json({ ok: true, service: "puffle-console" });
}
