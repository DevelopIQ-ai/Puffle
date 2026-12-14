import { NextResponse } from "next/server";
import { canManageOrgMembers, listChats, withConsoleOrg, withoutOthersPrivateChats } from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";
import type { OrgMember } from "@/lib/server/organization";

/**
 * The sidebar's chat list. `?q=` filters it in the database rather than in the
 * browser, because a chat's messages are not in the browser until that chat is
 * opened, and searching them is the point of the field. `?limit=` grows in
 * pages as the person scrolls toward older chats.
 */
const CHAT_LIST_PAGE = 100;
const CHAT_LIST_MAX = 5000;
const CHAT_LIST_SCAN_LIMIT = 6400;

function chatListLimit(value: string | null): number {
  const requested = value === null ? CHAT_LIST_PAGE : Number.parseInt(value, 10);
  if (!Number.isFinite(requested)) return CHAT_LIST_PAGE;
  return Math.min(CHAT_LIST_MAX, Math.max(CHAT_LIST_PAGE, requested));
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const search = params.get("q");
  const all = params.get("view") === "all";
  const archived = params.get("archived") === "1";
  const pageLimit = chatListLimit(params.get("limit"));
  return withConsoleOrg(async (orgId, caller) => {
    let chats = await listChats(orgId, {
        search: search?.slice(0, 200) ?? null,
        principalId: all ? undefined : caller.userId,
        includeLegacyUnowned: false,
        limit: pageLimit,
        archived
    });
    if (all) {
      // Other members' private chats are hidden after the database picks the
      // newest rows, so read further back until the page fills.
      const scanLimit = Math.max(CHAT_LIST_SCAN_LIMIT, pageLimit * 16);
      for (let limit = pageLimit; ; limit *= 4) {
        const readable = await withoutOthersPrivateChats(chats, caller);
        if (readable.length >= pageLimit || chats.length < limit || limit >= scanLimit) {
          chats = readable.slice(0, pageLimit);
          break;
        }
        chats = await listChats(orgId, { search: search?.slice(0, 200) ?? null, includeLegacyUnowned: false, limit: limit * 4, archived });
      }
    }
    const admin = canManageOrgMembers(caller);
    let members: OrgMember[] = [];
    if (all) {
      try {
        members = await organizationMembers(caller);
      } catch (cause) {
        console.warn("chat owner enrichment unavailable", cause instanceof Error ? cause.name : "unknown_error");
      }
    }
    const byId = new Map(members.map((member) => [member.userId, member]));
    return NextResponse.json({
      ok: true,
      chats: chats.map((chat) => {
        const owner = chat.ownerId === null ? undefined : byId.get(chat.ownerId);
        const mine = chat.ownerId === caller.userId;
        return {
          ...chat,
          ownerName: owner ? owner.name.trim() || owner.email || "User" : mine ? "You" : "Former member",
          ownerImageUrl: owner?.imageUrl ?? null,
          canManage: mine || admin,
          canContinue: mine
        };
      })
    });
  }, "/api/chats");
}
