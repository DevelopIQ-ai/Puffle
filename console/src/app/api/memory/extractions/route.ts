import { NextResponse } from "next/server";
import { listMemoryExtractionRuns, type MemoryExtractionRun } from "@puffle/memory";

import { withConsoleOrg } from "@/lib/server/console";

/**
 * The most recent memory extraction passes in the caller's org: one row per
 * finished turn, saying whether the pass wrote, skipped, or failed, and why.
 * The pass runs after the reply where nobody sees it, so this is how a member
 * learns that memory is stuck without reading server logs.
 */
export interface MemoryExtractionView {
  sessionId: string;
  turnId: string;
  status: MemoryExtractionRun["status"];
  gate: number | null;
  reason: string | null;
  written: string[];
  proposed: string[];
  refused: { path: string; detail: string }[];
  observedPluginSlugs: string[];
  eligibleSharedPluginSlugs: string[];
  seededPluginSlugs: string[];
  ranAt: string;
}

function view(run: MemoryExtractionRun): MemoryExtractionView {
  return {
    sessionId: run.sessionId,
    turnId: run.turnId,
    status: run.status,
    gate: run.gate,
    reason: run.reason,
    written: run.written,
    proposed: run.proposed,
    refused: run.refused,
    observedPluginSlugs: run.observedPluginSlugs,
    eligibleSharedPluginSlugs: run.eligibleSharedPluginSlugs,
    seededPluginSlugs: run.seededPluginSlugs,
    ranAt: run.ranAt.toISOString()
  };
}

export async function GET(request: Request) {
  return withConsoleOrg(async (orgId) => {
    const sessionId = new URL(request.url).searchParams.get("sessionId")?.trim() || undefined;
    if (sessionId !== undefined && sessionId.length > 200) {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const runs = (await listMemoryExtractionRuns(orgId, 20, sessionId)).map(view);
    return NextResponse.json({ ok: true, runs });
  });
}
