import { NextResponse } from "next/server";
import { listAutomationDefinitionNames, type MemoryPackage } from "@puffle/memory";

import { withConsoleOrg, type ConsoleCaller } from "@/lib/server/console";
import { memoryBrowser } from "@/lib/server/memory-browser";
import { organizationMembers } from "@/lib/server/organization";

export type MemoryPackageGroup = "org" | "user" | "connection" | "agent";

interface PackageNames {
  users: Map<string, { name: string; you: boolean }>;
  automations: Map<string, string>;
}

/**
 * Display names for the packages the sidebar lists. A name that cannot be
 * looked up (a member who left, an automation since deleted) falls back to a
 * plain label rather than hiding the package: what puffle remembers is always
 * shown.
 */
async function packageNames(orgId: string, caller: ConsoleCaller): Promise<PackageNames> {
  const [members, automations] = await Promise.all([
    organizationMembers(caller).catch(() => []),
    listAutomationDefinitionNames(orgId).catch(() => new Map<string, string>())
  ]);
  return {
    users: new Map(members.map((member) => [member.userId, { name: member.name, you: member.you }])),
    automations
  };
}

function describePackage(pkg: MemoryPackage, names: PackageNames): { group: MemoryPackageGroup; title: string; you: boolean } {
  switch (pkg.kind) {
    case "org":
      return { group: "org", title: "Organization memory", you: false };
    case "user": {
      const member = names.users.get(pkg.clerkUserId);
      return { group: "user", title: member?.name ?? pkg.clerkUserId, you: member?.you ?? false };
    }
    case "connection":
      return { group: "connection", title: pkg.connectionKey.charAt(0).toUpperCase() + pkg.connectionKey.slice(1), you: false };
    case "automation":
      return {
        group: "agent",
        title: names.automations.get(pkg.automationId) ?? `Removed agent (${pkg.automationId.slice(0, 8)})`,
        you: false
      };
    case "connections":
      return { group: "connection", title: "Integrations", you: false };
  }
}

/** The shared packages plus the caller's own user package, with their files. */
export async function GET() {
  return withConsoleOrg(async (orgId, caller) => {
    const [browser, names] = await Promise.all([memoryBrowser(orgId, caller.userId), packageNames(orgId, caller)]);
    const packages = (await browser.tree()).map((tree) => ({
      label: tree.label,
      ...describePackage(tree.package, names),
      writable: tree.writable,
      entries: tree.entries
    }));
    return NextResponse.json({ ok: true, packages });
  }, "/api/memory");
}
