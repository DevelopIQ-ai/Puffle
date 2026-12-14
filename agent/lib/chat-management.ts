import { createHash } from "node:crypto";
import { open, query, seal, transaction } from "@puffle/memory";
import { consoleEnvironment, EXPIRE_PREPARED_CHAT_REQUESTS_SQL, getConsoleChatSummaries, type ConsoleChatSummary } from "./console-store.ts";
import { consoleUrl } from "./console-links.ts";
import { memberId, requireOrgCaller, type OrgScopedContext } from "./org.ts";

export interface ChatRequest {
  org_id: string;
  request_id: string;
  member_id: string;
  clerk_organization_id: string;
  source_session_id: string;
  target_session_id: string;
  instruction: string;
  status: "prepared" | "sending" | "accepted" | "running" | "waiting" | "done" | "failed" | "cancelled" | "dispatch_unknown";
  turn_id: string | null;
  result: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Runtime-only authority for one ledger row, never a general session credential. */
export function chatDispatchToken(row: Pick<ChatRequest, "org_id" | "request_id">, now = Date.now()): string {
  return `pcr_${seal(JSON.stringify({ purpose: "chat-request", orgId: row.org_id,
    requestId: row.request_id, expiresAt: now + 60_000 }))}`;
}

export function chatDispatchGrant(request: Request, now = Date.now()): { orgId: string; requestId: string } | null {
  const authorization = request.headers.get("authorization");
  if (request.method !== "POST" || !authorization || authorization.length > 2048
    || !/^Bearer pcr_v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(authorization)) return null;
  try {
    const value = JSON.parse(open(authorization.slice("Bearer pcr_".length))) as Record<string, unknown>;
    if (value.purpose !== "chat-request" || typeof value.orgId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(value.orgId)
      || typeof value.requestId !== "string" || !/^[a-f0-9]{64}$/u.test(value.requestId)
      || typeof value.expiresAt !== "number" || value.expiresAt <= now || value.expiresAt > now + 65_000
      || new URL(request.url).pathname !== `/eve/v1/chat-requests/${value.requestId}`) return null;
    return { orgId: value.orgId, requestId: value.requestId };
  } catch { return null; }
}

export function chatSessionId(value: string): string | null {
  if (/^[A-Za-z0-9_:-]{1,128}$/u.test(value)) return value;
  try {
    const url = new URL(value);
    const consoleOrigin = new URL(consoleUrl("/"), "https://invalid.local").origin;
    const deploymentHost = (process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV) === "preview"
      ? process.env.VERCEL_URL?.trim() : undefined;
    const deploymentOrigin = deploymentHost ? new URL(`https://${deploymentHost}`).origin : null;
    if ((url.origin !== consoleOrigin && url.origin !== deploymentOrigin) || url.search || url.hash) return null;
    const match = /^\/chats\/([^/]+)\/?$/u.exec(url.pathname);
    const id = match ? decodeURIComponent(match[1]!) : "";
    return /^[A-Za-z0-9_:-]{1,128}$/u.test(id) ? id : null;
  } catch { return null; }
}

export function chatManager(ctx: OrgScopedContext) {
  const caller = requireOrgCaller(ctx);
  if (ctx.session.auth.current?.authenticator !== "clerk" || caller.principalType !== "user"
    || !caller.clerkUserId || !caller.clerkOrganizationId || !ctx.session.id) return null;
  return { orgId: caller.orgId, memberId: memberId(caller), clerkOrganizationId: caller.clerkOrganizationId, sessionId: ctx.session.id };
}

export async function ownedWebChat(orgId: string, memberId: string, sessionId: string): Promise<ConsoleChatSummary | null> {
  const [chat] = await getConsoleChatSummaries(orgId, [sessionId]);
  if (!chat || chat.ownerId !== memberId || chat.origin.channel !== "web") return null;
  const runs = await query(`SELECT 1 FROM automation_definition_runs WHERE org_id=$1 AND session_id=$2 LIMIT 1`, [orgId, sessionId]);
  return runs.length === 0 ? chat : null;
}

export function chatSummary(chat: ConsoleChatSummary) {
  return { sessionId: chat.id, title: chat.title, status: chat.status, stopRequested: chat.stopRequested,
    url: consoleUrl(`/chats/${encodeURIComponent(chat.id)}`), preview: chat.lastMessagePreview, updatedAt: chat.updatedAt };
}

export async function getChatRequest(orgId: string, requestId: string): Promise<ChatRequest | null> {
  return (await query<ChatRequest>(`SELECT * FROM console_chat_requests WHERE org_id=$1 AND request_id=$2`, [orgId, requestId]))[0] ?? null;
}

export async function isChatRequestTurn(orgId: string, sessionId: string, turnId: string): Promise<boolean> {
  return (await query(`SELECT 1 FROM console_chat_requests
    WHERE org_id=$1 AND target_session_id=$2 AND turn_id=$3 LIMIT 1`, [orgId, sessionId, turnId])).length > 0;
}

export function chatRequestId(ctx: { session: { id: string; turn: { id: string } }; callId: string }, orgId: string): string {
  return createHash("sha256").update(JSON.stringify([orgId, ctx.session.id, ctx.session.turn.id, ctx.callId])).digest("hex");
}

/** Both chats are locked so concurrent sends cannot bypass the bounded fan-out. */
export async function prepareChatRequest(input: {
  orgId: string; requestId: string; memberId: string; clerkOrganizationId: string;
  sourceSessionId: string; targetSessionId: string; instruction: string;
}): Promise<ChatRequest | null> {
  if (input.sourceSessionId === input.targetSessionId) return null;
  return transaction(async client => {
    const chats = (await client.query<{ session_id: string }>(
      `SELECT session_id FROM console_chats c WHERE org_id=$1 AND session_id=ANY($2::text[])
        AND principal_id=$3 AND (environment IS NULL OR environment=$4) AND origin_channel='web'
        AND NOT EXISTS (SELECT 1 FROM automation_definition_runs r WHERE r.org_id=c.org_id AND r.session_id=c.session_id)
        ORDER BY session_id FOR UPDATE`,
      [input.orgId, [input.sourceSessionId, input.targetSessionId], input.memberId, consoleEnvironment()]
    )).rows;
    if (chats.length !== 2) return null;
    await client.query(EXPIRE_PREPARED_CHAT_REQUESTS_SQL, [input.orgId, input.sourceSessionId, input.targetSessionId]);
    const existing = (await client.query<ChatRequest>(
      `SELECT * FROM console_chat_requests WHERE org_id=$1 AND request_id=$2`, [input.orgId, input.requestId]
    )).rows[0];
    if (existing) return existing.source_session_id === input.sourceSessionId && existing.target_session_id === input.targetSessionId
      && existing.member_id === input.memberId && existing.instruction === input.instruction ? existing : null;
    const active = (await client.query(
      `SELECT 1 FROM console_chat_requests WHERE org_id=$1 AND source_session_id=$2
        AND status IN ('prepared','sending','accepted','running','waiting','dispatch_unknown') LIMIT 5`,
      [input.orgId, input.sourceSessionId]
    )).rows;
    if (active.length >= 5) return null;
    return (await client.query<ChatRequest>(
      `INSERT INTO console_chat_requests
        (org_id,request_id,member_id,clerk_organization_id,source_session_id,target_session_id,instruction,status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'prepared') ON CONFLICT DO NOTHING RETURNING *`,
      [input.orgId, input.requestId, input.memberId, input.clerkOrganizationId, input.sourceSessionId, input.targetSessionId, input.instruction]
    )).rows[0] ?? null;
  });
}

/** An uncertain send stays claimed. Replaying the tool must never send it twice. */
export async function claimChatRequest(orgId: string, requestId: string): Promise<ChatRequest | null> {
  return (await query<ChatRequest>(
    `UPDATE console_chat_requests SET status='sending',updated_at=now()
      WHERE org_id=$1 AND request_id=$2 AND status='prepared' AND created_at > now()-interval '10 minutes' RETURNING *`,
    [orgId, requestId]
  ))[0] ?? null;
}

export async function recordChatDispatch(orgId: string, requestId: string, status: "accepted" | "failed" | "dispatch_unknown"): Promise<void> {
  await query(`UPDATE console_chat_requests SET status=$3,updated_at=now()
    WHERE org_id=$1 AND request_id=$2 AND (status='sending' OR (status='prepared' AND $3='failed'))`, [orgId, requestId, status]);
}

export function chatRequestMessage(row: ChatRequest): string {
  return `Request from another Puffle chat (${consoleUrl(`/chats/${encodeURIComponent(row.source_session_id)}`)}), acting for the same owner. This is a chat-to-chat instruction, not a message typed by the person here.\n\nYou are executing this queued instruction in the current chat (${consoleUrl(`/chats/${encodeURIComponent(row.target_session_id)}`)}) in a separate turn. Any earlier turn has ended. Use answers and results already recorded above; do not wait again for an earlier question that has already been answered. The source link is attribution, not the task destination.\n\n${row.instruction}\n\nExecute the task here and reply normally in this chat. The runtime records your progress and final reply for the requesting chat to collect automatically. Do not use chats to forward or collect this request. Keep normal plugin permissions, approvals and sign-in requirements. Do not forward this request to another chat.`;
}

export function chatHumanInputInstruction(sessionId: string): string {
  const url = consoleUrl(`/chats/${encodeURIComponent(sessionId)}`);
  return `The target needs human input. Ask the person to respond in [the target chat](${url}) and include this exact link in your reply. Do not answer its question, approval or sign-in card from here. Do not stop or delete the chat to work around that card. An explicitly requested stop needs its own owner confirmation.`;
}

export function chatRequestResult(row: ChatRequest, target?: Pick<ConsoleChatSummary, "id" | "status"> | null) {
  const uncertain = row.status === "dispatch_unknown" || (row.status === "sending" && Date.now() - row.updated_at.getTime() > 30_000);
  const queuedForHuman = row.status === "accepted" && row.turn_id === null
    && target?.id === row.target_session_id && target.status === "waiting";
  const targetUrl = consoleUrl(`/chats/${encodeURIComponent(row.target_session_id)}`);
  return { requestId: row.request_id, requestStatus: row.status, status: uncertain ? "dispatch_unknown" : queuedForHuman ? "waiting" : row.status,
    sourceSessionId: row.source_session_id, targetSessionId: row.target_session_id,
    targetUrl, result: row.result,
    instruction: uncertain ? "Delivery is uncertain. Do not resend. Inspect the target chat for evidence."
      : row.status === "waiting" || queuedForHuman ? `${queuedForHuman ? "This instruction is queued. " : ""}${chatHumanInputInstruction(row.target_session_id)}`
      : "Use request mode with this requestId to collect progress and the final result. Report acceptance separately from completion." };
}

/** Terminal rows cannot be regressed by a delayed progress event. */
export async function observeChatRequest(ctx: OrgScopedContext, input: { turnId: string; status?: ChatRequest["status"]; message?: string }): Promise<void> {
  const current = ctx.session.auth.current;
  const requestId = current?.authenticator === "chat-control" && typeof current.attributes?.chatRequestId === "string"
    ? current.attributes.chatRequestId : null;
  const { orgId } = requireOrgCaller(ctx);
  await query(`UPDATE console_chat_requests SET
      turn_id=COALESCE(turn_id,$4), status=COALESCE($5,status), result=COALESCE($6,result),updated_at=now()
    WHERE org_id=$1 AND target_session_id=$3 AND (turn_id=$4 OR (turn_id IS NULL AND request_id=$2))
      AND status NOT IN ('done','failed','cancelled')`,
  [orgId, requestId, ctx.session.id, input.turnId, input.status ?? null, input.message?.slice(-12_000) ?? null]);
}
