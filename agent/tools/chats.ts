import { defineTool } from "eve/tools";
import { z } from "zod";
import { getCurrentConsoleChatGoal, pauseConsoleChatGoal, sealingConfigured, transaction } from "@puffle/memory";
import { deleteChat, listChats, renameChat, requestChatStop } from "../lib/console-store.ts";
import { chatDispatchToken, chatHumanInputInstruction, chatManager, chatRequestId, chatRequestResult, chatSessionId, chatSummary, getChatRequest, isChatRequestTurn, ownedWebChat, prepareChatRequest } from "../lib/chat-management.ts";
import { eveInternalHost } from "../lib/eve-internal-connection.ts";
import { memberId, withOrgScope } from "../lib/org.ts";
import { runHumanWorkspaceControl } from "../lib/workspace-management.ts";
import { nativeManagementApprovalWording } from "../lib/approval-wording.ts";
import { recordWorkspaceControlDecline, workspaceControlDeclined } from "../lib/workspace-control.ts";

const inputSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("list"), search: z.string().max(200).optional(), limit: z.number().int().min(1).max(30).default(10) }),
  z.object({ mode: z.literal("get"), chat: z.string().min(1).max(1000) }),
  z.object({ mode: z.literal("send"), chat: z.string().min(1).max(1000), instruction: z.string().trim().min(1).max(8000) }),
  z.object({ mode: z.literal("rename"), chat: z.string().min(1).max(1000), title: z.string().trim().min(1).max(120) }),
  z.object({ mode: z.literal("stop"), chat: z.string().min(1).max(1000) }),
  z.object({ mode: z.literal("delete"), chat: z.string().min(1).max(1000) }),
  z.object({ mode: z.literal("request"), requestId: z.string().regex(/^[a-f0-9]{64}$/u), waitSeconds: z.number().int().min(0).max(20).default(0) })
]);

export default defineTool({
  description: "Manage your existing console chats, not standing agents or fresh subagents. list finds your chats; get inspects status and a bounded preview; memory reads older passages. send queues an attributed instruction, including continuation of an idle chat, only when requested. rename changes a title. stop requests cancellation of the current turn and pauses its active Goal; inspect status before claiming it stopped. Stopping another chat waiting on human input needs native owner confirmation. delete removes a settled chat from the list/search, not its runtime audit, and requires its owner's approval. Never stop/delete a chat to answer or work around its pending card; link the person there instead. Approving another chat's pending action does not mean deleting that chat. The current manager chat cannot delete itself. Supply a session ID or exact Puffle chat URL; current selects this chat for get/rename/stop. It cannot control another member's chats, self-message, forward a delegated instruction, or answer approvals/sign-in cards. Queueing does not interrupt work. request reads a saved request by requestId. When the person asks to collect or check status, progress or results, call request with that existing requestId and waitSeconds, then report the returned state. Acknowledging an earlier send is not a collection read. Collecting never resends the instruction. Never call queued work completed. Failed/inactive chats need their owner to reopen them; never retry uncertain writes.",
  inputSchema,
  approval: {
    prompt: ({ input }) => nativeManagementApprovalWording("chats", input) ?? "Approve this chat change?",
    request: async ctx => {
      const input = ctx.toolInput;
      if (input?.mode !== "delete" && input?.mode !== "stop") return "not-applicable";
      try {
        const manager = chatManager(ctx);
        if (!manager || ctx.session.parent) return { type: "denied", reason: "Only the chat owner can request this change." };
        return await withOrgScope(ctx, async caller => {
          const id = input.chat === "current" ? manager.sessionId : chatSessionId(input.chat);
          const target = id ? await ownedWebChat(manager.orgId, manager.memberId, id) : null;
          if (!target || (input.mode === "delete" && target.id === manager.sessionId) || !await ownedWebChat(manager.orgId, manager.memberId, manager.sessionId)
            || await isChatRequestTurn(manager.orgId, manager.sessionId, ctx.session.turn.id)) {
            return { type: "denied" as const, reason: "Only this person's own chats can be changed; the manager cannot delete itself." };
          }
          for (const mode of ["delete", "stop"] as const) {
            if (await workspaceControlDeclined(ctx, caller, `chats:${mode}`, { mode, chat: target.id })) {
              return { type: "denied" as const, reason: "The person declined changing this chat. Do not ask again without a new explicit human request." };
            }
          }
          if (input.mode === "stop") return target.status === "waiting" && target.id !== manager.sessionId ? "user-approval" as const : "not-applicable" as const;
          if (target.status === "waiting") return { type: "denied" as const, reason: chatHumanInputInstruction(target.id) };
          if (target.status === "running") return { type: "denied" as const, reason: "Stop the active chat and inspect its status before deleting it." };
          return "user-approval" as const;
        });
      } catch { return { type: "denied", reason: "Chat ownership could not be verified." }; }
    },
    response: async ctx => {
      const responder = ctx.response.principal;
      if (responder.principalType !== "user") return { status: "rejected", reason: "Only the chat owner can answer." };
      try {
        const session = { id: ctx.session.id, turn: ctx.session.turn, auth: { current: responder } };
        return await withOrgScope({ session }, async caller => {
          const source = await ownedWebChat(caller.orgId, memberId(caller), ctx.session.id);
          if (!source) return { status: "rejected" as const, reason: "Only the chat owner can answer." };
          if (ctx.response.decision === "deny") {
            const input = ctx.request.toolInput;
            const mode = input?.mode === "delete" || input?.mode === "stop" ? input.mode : null;
            const id = input && (input.mode === "delete" || input.mode === "stop")
              ? input.chat === "current" ? ctx.session.id : chatSessionId(input.chat) : null;
            if (!id || !mode || !await recordWorkspaceControlDecline({ session, callId: ctx.request.callId }, caller, `chats:${mode}`, { mode, chat: id })) {
              return { status: "rejected" as const, reason: "The decline could not be recorded. Please try again." };
            }
          }
          return { status: "allowed" as const };
        });
      } catch { return { status: "rejected", reason: "Chat ownership could not be verified." }; }
    }
  },
  async execute(input, ctx) {
    const manager = chatManager(ctx);
    if (!manager || ctx.session.parent) return { ok: false, code: "owner_chat_required", message: "Chat management requires a signed-in person's own console chat. Delegated and unattended turns cannot control chats." };
    return withOrgScope(ctx, async caller => {
      if (await isChatRequestTurn(manager.orgId, manager.sessionId, ctx.session.turn.id)) {
        return { ok: false, code: "owner_chat_required", message: "A chat-managed turn cannot forward instructions, including after human input." };
      }
      if (!await ownedWebChat(manager.orgId, manager.memberId, manager.sessionId)) return { ok: false, code: "owner_chat_required" };
      if (input.mode === "list") {
        const chats = await listChats(manager.orgId, { principalId: manager.memberId, search: input.search ?? null, limit: input.limit, originChannel: "web" });
        return { ok: true, chats: chats.map(chatSummary) };
      }
      if (input.mode === "request") {
        const deadline = Date.now() + input.waitSeconds * 1000;
        for (;;) {
          const row = await getChatRequest(manager.orgId, input.requestId);
          if (!row || row.member_id !== manager.memberId || row.source_session_id !== manager.sessionId) return { ok: false, code: "not_available" };
          const target = await ownedWebChat(manager.orgId, manager.memberId, row.target_session_id);
          if (!target) return { ok: false, code: "not_available" };
          const result = chatRequestResult(row, target);
          if (["done", "failed", "cancelled", "waiting", "dispatch_unknown"].includes(result.status) || Date.now() >= deadline || ctx.abortSignal.aborted) return { ok: true, ...result };
          await new Promise<void>(resolve => {
            const finish = () => { clearTimeout(timer); ctx.abortSignal.removeEventListener("abort", finish); resolve(); };
            const timer = setTimeout(finish, Math.min(1000, deadline - Date.now()));
            ctx.abortSignal.addEventListener("abort", finish, { once: true });
          });
        }
      }
      const sessionId = input.chat === "current" ? manager.sessionId : chatSessionId(input.chat);
      if (sessionId && (input.mode === "rename" || input.mode === "stop" || input.mode === "send" || input.mode === "delete")) {
        for (const mode of ["delete", "stop"] as const) {
          if (await workspaceControlDeclined(ctx, caller, `chats:${mode}`, { mode, chat: sessionId })) {
            return { ok: false, status: "declined", instruction: `The person declined ${mode === "delete" ? "deleting" : "stopping"} this chat. Do not make related changes without a new explicit request.` };
          }
        }
      }
      if (input.mode === "rename" || input.mode === "stop" || input.mode === "delete") {
        return runHumanWorkspaceControl(ctx, `chats:${input.mode}`, sessionId ? { ...input, chat: sessionId } : input, async () => transaction(async client => {
          if (input.mode === "stop" && sessionId) await client.query(
            "SELECT session_id FROM console_chats WHERE org_id=$1 AND session_id=$2 AND principal_id=$3 FOR UPDATE",
            [manager.orgId, sessionId, manager.memberId]
          );
          const target = sessionId ? await ownedWebChat(manager.orgId, manager.memberId, sessionId) : null;
          if (!target) return { ok: false, code: "not_available" };
          const responder = ctx.approval?.responder;
          const ownerApproved = responder?.principalType === "user" && responder.attributes?.orgId === manager.orgId
            && responder.attributes?.clerkUserId === manager.memberId;
          if (input.mode === "rename") return { ok: await renameChat(manager.orgId, target.id, input.title), sessionId: target.id, title: input.title };
          if (input.mode === "stop") {
            if (target.status === "waiting" && target.id !== manager.sessionId && !ownerApproved) {
              return { ok: false, code: "owner_approval_required", instruction: chatHumanInputInstruction(target.id) };
            }
            const goal = await getCurrentConsoleChatGoal(manager.orgId, target.id);
            if (goal?.lifecycleStatus === "active" && !await pauseConsoleChatGoal({ orgId: manager.orgId, goalId: goal.goalId, expectedStateVersion: goal.stateVersion, reason: "owner_paused" })) {
              return { ok: false, code: "goal_changed", instruction: "Inspect the chat again; its task changed before it could be paused." };
            }
            const status = await requestChatStop(manager.orgId, target.id);
            return { ok: true, sessionId: target.id, status: status === "accepted" ? "stop_requested" : "no_active_turn",
              instruction: status === "accepted"
                ? "Only a stop request is confirmed. Inspect the chat before claiming cancellation. Do not answer its approval or sign-in cards."
                : "The chat has no active turn; no cancellation was requested. Do not claim it was stopped." };
          }
          if (target.id === manager.sessionId || !ownerApproved) return { ok: false, code: "owner_approval_required" };
          const deleted = await deleteChat(manager.orgId, target.id, { ownerId: manager.memberId, runSequence: target.runSequence });
          return { ok: deleted, sessionId: target.id, status: deleted ? "removed_from_chat_list_and_search" : "chat_changed_or_active",
            instruction: deleted ? "The runtime audit remains. This is not erasure of the durable execution history." : "Inspect and stop active work before asking for deletion again." };
        }));
      }
      const target = sessionId ? await ownedWebChat(manager.orgId, manager.memberId, sessionId) : null;
      if (!target) return { ok: false, code: "not_available", message: "That chat is not available in your workspace. Use list or supply one of your chat links." };
      if (input.mode === "get") return { ok: true, chat: chatSummary(target), instruction: target.status === "waiting" ? chatHumanInputInstruction(target.id) : undefined };
      const host = eveInternalHost();
      if (!host || !sealingConfigured()) return { ok: false, code: "dispatch_unavailable" };
      const row = await prepareChatRequest({ orgId: manager.orgId, requestId: chatRequestId(ctx, manager.orgId),
        memberId: manager.memberId, clerkOrganizationId: manager.clerkOrganizationId,
        sourceSessionId: manager.sessionId, targetSessionId: target.id, instruction: input.instruction });
      if (!row) return { ok: false, code: "not_available_or_busy", message: "Cannot send to this chat. Self-messaging is not allowed; a target can have only one outstanding request and a manager at most five." };
      if (row.status !== "prepared") return { ok: true, ...chatRequestResult(row, target) };
      try {
        const response = await fetch(new URL(`/eve/v1/chat-requests/${row.request_id}`, host), {
          method: "POST", redirect: "error", cache: "no-store",
          headers: { authorization: `Bearer ${chatDispatchToken(row)}` },
          signal: AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(15_000)])
        });
        if (!response.ok) return { ok: false, ...chatRequestResult(row), code: "dispatch_refused", message: "Delivery was not confirmed. Inspect this request before trying anything else." };
        return { ok: true, ...chatRequestResult(await getChatRequest(manager.orgId, row.request_id) ?? row,
          await ownedWebChat(manager.orgId, manager.memberId, row.target_session_id)) };
      } catch {
        const latest = await getChatRequest(manager.orgId, row.request_id);
        return { ok: false, ...chatRequestResult(latest ?? row), code: "dispatch_not_confirmed", message: "Delivery was not confirmed. Inspect this request; do not send a new instruction." };
      }
    });
  }
});
