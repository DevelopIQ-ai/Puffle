import { NextResponse } from "next/server";
import * as memory from "@puffle/memory";
import { canManageOrgMembers, withConsoleOrgAdmin } from "@/lib/server/console";
import { OrgDirectoryError, orgDirectory } from "@/lib/server/organization";

/**
 * The workspace's exportable records, as one JSON download: the member
 * roster from clerk plus tenant database rows without credentials or
 * conversation history. Admin only, because the remaining records include
 * every member's workspace data, not just the requester's.
 *
 * The payload is assembled and answered directly rather than stored: a saved
 * copy in a bucket would be a second place the same data has to be erased
 * from, which is exactly what an export is meant to avoid needing.
 */
export async function GET() {
  return withConsoleOrgAdmin(async (orgId, caller) => {
    try {
      const [organization, tenant] = await Promise.all([
        orgDirectory(caller, canManageOrgMembers(caller)),
        memory.findTenant(orgId)
      ]);
      const slug = organization.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      const encoder = new TextEncoder();
      const chunks = exportChunks(organization, tenant, orgId);
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await chunks.next();
            if (next.done) controller.close();
            else controller.enqueue(encoder.encode(next.value));
          } catch (cause) {
            controller.error(cause);
          }
        },
        async cancel() {
          await chunks.return();
        }
      });
      return new Response(stream, {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "content-disposition": `attachment; filename="puffle-export-${slug || "workspace"}.json"`
        }
      });
    } catch (cause) {
      return failure(cause);
    }
  }, "/api/organization/export");
}

async function* exportChunks(
  organization: Awaited<ReturnType<typeof orgDirectory>>,
  tenant: Awaited<ReturnType<typeof memory.findTenant>>,
  orgId: string
): AsyncGenerator<string, void, void> {
  yield `{"exportVersion":1,"exportedAt":${JSON.stringify(new Date().toISOString())},"excluded":["workflow_history","conversation_history","blob_contents","saved_computer_files"],"organization":${JSON.stringify(organization)},"tables":[`;
  let currentTable: string | null = null;
  let pendingComma = false;
  if (tenant !== null) {
    for await (const batch of memory.iterateWorkspaceSnapshot(tenant.postgresUrl, orgId)) {
      if (batch.table !== currentTable) {
        if (currentTable !== null) yield "]},";
        yield `{"table":${JSON.stringify(batch.table)},"rows":[`;
        pendingComma = false;
        currentTable = batch.table;
      }
      if (batch.rows.length > 0) {
        yield `${pendingComma ? "," : ""}${batch.rows.map((row) => JSON.stringify(row)).join(",")}`;
        pendingComma = true;
      }
    }
  }
  if (currentTable !== null) yield "]}";
  yield "]}";
}

function failure(cause: unknown): NextResponse {
  if (cause instanceof OrgDirectoryError) {
    return NextResponse.json({ ok: false, error: cause.message }, { status: cause.status });
  }
  throw cause;
}
