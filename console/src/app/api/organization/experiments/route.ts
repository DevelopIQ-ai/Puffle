import * as memory from "@puffle/memory";
import { NextResponse } from "next/server";
import { consoleEnvironment } from "../../../../../../agent/lib/console-store";
import { withConsoleOrg, withConsoleOrgAdmin } from "@/lib/server/console";
import { canManageOrgConfig } from "@/lib/server/console-permissions";

/**
 * Which experimental features this workspace has turned on. Any member may
 * read them; only an admin may turn one on or off.
 */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => NextResponse.json({
    ok: true,
    experiments: await memory.workspaceExperiments(orgId, consoleEnvironment()),
    canManage: canManageOrgConfig(caller)
  }), "/api/organization/experiments");
}

export async function PUT(request: Request) {
  return withConsoleOrgAdmin(async (orgId, caller) => {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const { experiment, enabled } = (body ?? {}) as { experiment?: unknown; enabled?: unknown };
    if (!memory.isExperiment(experiment) || typeof enabled !== "boolean") {
      return NextResponse.json({ ok: false, error: "bad_experiment" }, { status: 400 });
    }
    await memory.setExperiment(orgId, consoleEnvironment(), experiment, enabled, caller.userId);
    return NextResponse.json({ ok: true, experiments: await memory.workspaceExperiments(orgId, consoleEnvironment()), canManage: true });
  }, "/api/organization/experiments");
}
