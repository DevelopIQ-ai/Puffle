import * as memory from "@puffle/memory";
import { consoleEnvironment } from "../../../../../../agent/lib/console-store";
import { sitesConfig } from "../../../../../../agent/lib/sites";
import { consoleAuthSession } from "@/lib/server/auth-session";
import { withConsoleOrg } from "@/lib/server/console";
import { siteGrantUrl, siteNotice } from "@/lib/server/sites";

/**
 * Where a site's gate sends a visitor without access. Signs them in, checks the
 * site is theirs or shared with them, then sends them back with a short grant.
 */
export async function GET(request: Request, { params }: { params: Promise<{ siteId: string }> }) {
  const { siteId } = await params;
  const url = new URL(request.url);
  const session = await consoleAuthSession();
  if (!session.userId) return session.redirectToSignIn({ returnBackUrl: url.toString() });
  return withConsoleOrg(async (orgId, caller) => {
    const config = sitesConfig();
    if (config === null) return siteNotice(503, "Sites are not available on this deployment.");
    if (siteId.length === 0 || siteId.length > 80) return siteNotice(404, "This site does not exist or has not been shared with you.");
    const wanted = url.searchParams.get("org");
    if (wanted !== null && wanted !== orgId) {
      return siteNotice(403, "This site belongs to another workspace. Switch to that workspace in Puffle, then open the link again.");
    }
    if (!(await memory.experimentEnabled(orgId, consoleEnvironment(), "sites"))) {
      return siteNotice(403, "Sites are turned off for this workspace. A workspace admin can turn them on in Puffle under Settings, Experimental.");
    }
    const site = await memory.getSite(orgId, consoleEnvironment(), siteId);
    if (site === null || !memory.siteVisibleTo(site, caller.userId)) {
      return siteNotice(404, "This site does not exist or has not been shared with you. Ask its owner to share it.");
    }
    if (site.liveVersion === null) return siteNotice(404, "This site has not been published yet.");
    return new Response(null, { status: 303, headers: { location: siteGrantUrl(config, site, url.searchParams.get("return")), "cache-control": "no-store" } });
  }, "/sites/[siteId]/open");
}
