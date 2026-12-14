import * as memory from "@puffle/memory";
import { NextResponse } from "next/server";
import { z } from "zod";
import { consoleEnvironment } from "../../../../../../../agent/lib/console-store";
import { withConsoleOrg } from "@/lib/server/console";
import { organizationMembers } from "@/lib/server/organization";

const sharingBody = z.object({
  members: z.array(z.string().min(1).max(200)).max(200).default([]),
  orgWide: z.boolean().default(false)
}).strict();

async function ownSite(orgId: string, userId: string, siteId: string) {
  if (siteId.length === 0 || siteId.length > 80) return null;
  const site = await memory.getSite(orgId, consoleEnvironment(), siteId);
  return site !== null && site.ownerMemberId === userId ? site : null;
}

/** Who the caller's own site is shared with. Nobody else may read this. */
export async function GET(_request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  return withConsoleOrg(async (orgId, caller) => {
    const site = await ownSite(orgId, caller.userId, siteId);
    if (site === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    const memberIds = new Set((await organizationMembers(caller)).map((member) => member.userId));
    return NextResponse.json({ ok: true, sharing: { members: site.sharing.members.filter((member) => memberIds.has(member)), orgWide: site.sharing.orgWide } });
  }, "/api/sites/[siteId]/sharing");
}

/** Replaces who the caller's own site is shared with. Sites start private to their owner. */
export async function PUT(request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  return withConsoleOrg(async (orgId, caller) => {
    const site = await ownSite(orgId, caller.userId, siteId);
    if (site === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    const parsed = sharingBody.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ ok: false, error: "invalid_sharing" }, { status: 400 });
    const memberIds = new Set((await organizationMembers(caller)).map((member) => member.userId));
    // Someone who has left the workspace stays out: saved, they are dropped; new, they are refused.
    const saved = new Set(site.sharing.members);
    if (parsed.data.members.some((member) => !memberIds.has(member) && !saved.has(member))) {
      return NextResponse.json({ ok: false, error: "unknown_member" }, { status: 400 });
    }
    const members = parsed.data.members.filter((member) => memberIds.has(member));
    const sharing = await memory.shareOwnSite(orgId, consoleEnvironment(), caller.userId, site.siteId, { ...parsed.data, members });
    if (sharing === null) return NextResponse.json({ ok: false, error: "not_found" }, { status: 404 });
    return NextResponse.json({ ok: true, sharing: { members: sharing.members, orgWide: sharing.orgWide } });
  }, "/api/sites/[siteId]/sharing");
}
