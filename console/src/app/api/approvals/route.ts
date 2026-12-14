import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";
import { alwaysAllowPendingCall, consoleMemberOrgContext, pendingApprovalIntent } from "@/lib/server/connections";
import { answerExecutorApprovalCard, renewExecutorApprovalCard } from "../../../../../agent/lib/executor";

const unavailableApprovalMessage = "This approval is no longer available or permitted. Refresh the chat and check the account's access and Plugin permissions.";

/**
 * What the question a chat is waiting on is actually about.
 *
 * A paused call is a call in one of this workspace's own services, and the chat
 * by itself only knows that Puffle's one outward tool wants an answer. GET turns
 * the paused call into the service, the account and the act, in words, so the
 * card in the conversation can say what is about to happen. It is the same
 * answer any other channel would render, which is what keeps Slack from needing
 * a second idea of what an approval is.
 *
 * POST turns that one call into a standing yes. The rule is written from what
 * Puffle recorded when the call paused, never from anything the browser sent, so
 * the most a caller can allow is the call they were already being asked about,
 * and it lands in the same rules the Plugins page shows. On the embedded
 * Executor members may grant a standing yes for their own personal accounts.
 * Shared permissions and legacy Executor permissions require an administrator,
 * which Puffle enforces where it writes them.
 */
export async function GET(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const session = new URL(request.url).searchParams.get("session") ?? "";
    const call = new URL(request.url).searchParams.get("call") ?? "";
    if (session === "" || call === "") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    return NextResponse.json({ ok: true, intent: await pendingApprovalIntent(orgId, session, call, caller) });
  }, "/api/approvals");
}

export async function POST(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body = await request.json().catch(() => null) as {
      session?: unknown; call?: unknown; requestId?: unknown; decision?: unknown;
    } | null;
    if (body === null || typeof body !== "object") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const session = typeof body.session === "string" ? body.session : "";
    const call = typeof body.call === "string" ? body.call : "";
    if (session === "" || call === "") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    if ("decision" in body || "requestId" in body) {
      if ((body.decision !== "approve" && body.decision !== "decline")
        || typeof body.requestId !== "string" || body.requestId.trim() === "") {
        return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
      const result = await answerExecutorApprovalCard(consoleMemberOrgContext(orgId, caller), {
        sessionId: session, callId: call, requestId: body.requestId, decision: body.decision
      });
      if (result.status !== "answered") {
        return NextResponse.json({ ok: false, ...result, error: result.message ?? (result.status === "forbidden" ? unavailableApprovalMessage : result.status) }, {
          status: result.status === "forbidden" ? 403 : 409
        });
      }
      return NextResponse.json({ ok: true, ...result });
    }
    const saved = await alwaysAllowPendingCall(orgId, session, call, caller);
    if (saved.status === "forbidden") {
      return NextResponse.json({ ok: false, error: "forbidden" }, { status: 403 });
    }
    if (saved.status === "not_configured") {
      return NextResponse.json({ ok: false, error: "not_configured" }, { status: 409 });
    }
    if (saved.status === "failed") {
      return NextResponse.json({ ok: false, error: saved.message }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  }, "/api/approvals");
}

export async function PATCH(request: Request) {
  return withConsoleOrg(async (orgId, caller) => {
    const body: unknown = await request.json().catch(() => null);
    if (typeof body !== "object" || body === null || !("session" in body) || !("call" in body)
      || typeof body.session !== "string" || body.session.trim() === ""
      || typeof body.call !== "string" || body.call.trim() === "") {
      return NextResponse.json({ ok: false, error: "bad_request" }, { status: 400 });
    }
    const result = await renewExecutorApprovalCard(consoleMemberOrgContext(orgId, caller), {
      sessionId: body.session,
      callId: body.call,
      ...("approve" in body && body.approve === true ? { approve: true } : {})
    });
    if (result.status !== "renewed") {
      return NextResponse.json({ ok: false, ...result, error: result.message ?? (result.status === "forbidden" ? unavailableApprovalMessage : result.status) }, {
        status: result.status === "forbidden" ? 403 : 409
      });
    }
    return NextResponse.json({ ok: true, ...result });
  }, "/api/approvals");
}
