import { NextResponse } from "next/server";
import {
  carryChatOwnerOnly,
  chatPermission,
  continueChat,
  getTrustedConsoleChatLineage,
  withConsoleOrg,
  type ChatPermission
} from "@/lib/server/console";

const SESSION_ID = /^[a-zA-Z0-9_:-]{1,128}$/;
const TARGET_OWNERSHIP_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1_600, 2_400, 2_400, 2_400] as const;
const SOURCE_ROW_RETRY_DELAYS_MS = [150, 300, 600, 1_200, 2_000, 2_400] as const;

const wait = (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs));

/**
 * A replacement session is visible to the browser just before Eve's
 * `turn.started` handler records its verified owner. Wait only for that fresh
 * target: an unclaimed source is not a continuation the caller may authorize.
 * Every retry re-runs the full identity check, so a session claimed by another
 * workspace or member is still refused immediately when that claim appears.
 */
async function waitForClaimedPermission(
  readPermission: () => Promise<ChatPermission>,
  delays: readonly number[] = TARGET_OWNERSHIP_RETRY_DELAYS_MS,
  pause: (delayMs: number) => Promise<void> = wait
): Promise<ChatPermission> {
  let permission = await readPermission();
  for (const delay of delays) {
    if (permission !== "unclaimed") return permission;
    await pause(delay);
    permission = await readPermission();
  }
  return permission;
}

function permissionRefusal(permission: ChatPermission): Response | null {
  if (permission === "none") {
    return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
  }
  if (permission === "reader" || permission === "admin") {
    return NextResponse.json({ ok: false, error: "read_only" }, { status: 403 });
  }
  if (permission === "unclaimed") {
    return NextResponse.json({ ok: false, error: "ownership_pending" }, { status: 409 });
  }
  return null;
}

/**
 * Re-keys a chat onto the fresh eve session that continues it, after the one
 * it ran on died. Both session ids arrive from the browser, so both are
 * claims: a session known to belong to another org cannot be continued from
 * or into, and an unknown one is treated the way the chat index treats it
 * everywhere else. Ownership itself is still only ever written by the
 * runtime, from the principal that actually ran the turn.
 */
export async function POST(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  return withConsoleOrg(async (orgId, caller, diagnostics) => {
    const { sessionId } = await params;
    if (!SESSION_ID.test(sessionId)) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_json" }, { status: 400 });
    }
    const to = body.to;
    if (typeof to !== "string" || !SESSION_ID.test(to) || to === sessionId) {
      return NextResponse.json({ ok: false, error: "bad_session_id" }, { status: 400 });
    }
    const sourcePermission = await chatPermission(orgId, caller, sessionId);
    const sourceRefusal = permissionRefusal(sourcePermission);
    if (sourceRefusal !== null) return sourceRefusal;
    diagnostics.chat(sessionId, sourcePermission);

    const targetPermission = await waitForClaimedPermission(() => chatPermission(orgId, caller, to));
    const targetRefusal = permissionRefusal(targetPermission);
    if (targetRefusal !== null) return targetRefusal;

    /**
     * The source's own index row is written by a detached runtime write that
     * can still be landing even after the fresh target is claimed. A `false`
     * here is sticky: nothing else ever re-links the lineage, so a chat whose
     * rollover beats that write would lose its prior history for good. Wait
     * for the row rather than accepting the miss.
     */
    // The continuation replays this chat's history, so a chat kept private to
    // its owner stays private before the two are linked.
    await carryChatOwnerOnly(orgId, sessionId, to);
    let continued = await continueChat(orgId, sessionId, to);
    for (const delay of SOURCE_ROW_RETRY_DELAYS_MS) {
      if (continued) break;
      await wait(delay);
      continued = await continueChat(orgId, sessionId, to);
    }
    if (!continued) {
      // A retry may arrive after the first request committed but its response
      // was lost. Only the server-owned lineage can confirm that outcome.
      const target = await getTrustedConsoleChatLineage(orgId, to);
      if (!target?.priorSessionIds.includes(sessionId)) {
        return NextResponse.json({ ok: false, error: "continuation_not_recorded" }, { status: 409 });
      }
    }
    return NextResponse.json({ ok: true, continued: true });
  }, "/api/chats/[sessionId]/continue");
}
