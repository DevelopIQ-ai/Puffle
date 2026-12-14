import { createHash } from "node:crypto";
import { defineTool, toolOutput } from "eve/tools";
import { z } from "zod";
import {
  createSite, experimentEnabled, finishSiteVersion, getSite, getSiteVersion, listVisibleSites, recordSiteDeployment, reserveSiteVersion,
  publishSiteVersionLive, setLiveSiteVersion, setSiteProject, withSiteLiveLock, type Site
} from "@puffle/memory";
import { consoleEnvironment } from "../lib/console-store";
import { consoleOrigin } from "../lib/console-origin";
import { memberId, requireOrgCaller, withOrgScope } from "../lib/org";
import {
  createSiteDeployment, ensureSiteProject, promoteSiteDeployment, waitForSiteDeployment, siteDigest, siteFile, siteFileProblem, siteSlug, siteUrl,
  sitesConfig, skippedSitePath, SITE_FILE_BYTE_LIMIT, SITE_FILE_LIMIT, SITE_TOTAL_BYTE_LIMIT, VercelSitesError, type SiteFile
} from "../lib/sites";

const inputSchema = z.object({
  action: z.enum(["publish", "list", "restore"]).describe("publish a folder as a new version, list sites this person can open, or restore an earlier version."),
  path: z.string().min(1).max(1000).optional().describe("publish: the finished site folder in your sandbox, with index.html at its top. A relative path resolves from /workspace."),
  title: z.string().min(1).max(80).optional().describe("publish: a short name for a new site. Also shapes its link."),
  siteId: z.string().min(1).max(80).optional().describe("publish: update this existing site instead of making a new one. restore: the site."),
  version: z.number().int().positive().optional().describe("restore: the version to make live again.")
}).strict();

type Failure = { readonly ok: false; readonly reason: string };

interface SiteSummary {
  readonly siteId: string;
  readonly title: string;
  readonly url: string;
  readonly version: number | null;
  readonly owned: boolean;
  readonly shared: "private" | "members" | "workspace";
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function sharedLabel(site: Site): SiteSummary["shared"] {
  if (site.sharing.orgWide) return "workspace";
  return site.sharing.members.length > 0 ? "members" : "private";
}

export default defineTool({
  description:
    "Publish a website you built in your sandbox to a private link, like ChatGPT sites. Build plain files first (index.html at the top of a folder, plus CSS, JavaScript, images; no server code, build step, database or secrets), check it on the computer, then call publish. " +
    "The site is private to the person you are talking to; they share it with members or the workspace from the site card. To change a site, edit the files and publish again with its siteId: the link stays the same and a new version goes live. " +
    "Never say a site is live unless this returns ok, and give the returned url, never a sandbox path. " +
    "Sites are experimental and off until a workspace admin turns them on in Settings, Experimental; if this says they are off, tell the person that instead of building one.",
  inputSchema,
  async execute(input, ctx) {
    const caller = requireOrgCaller(ctx);
    const config = sitesConfig();
    if (config === null) return { ok: false as const, reason: "Publishing sites is not set up on this deployment." } satisfies Failure;
    if (caller.principalType !== "user") return { ok: false as const, reason: "Only a person can publish a site, not an automation." } satisfies Failure;
    const owner = memberId(caller);
    const environment = consoleEnvironment();
    const enabled = await withOrgScope(ctx, async ({ orgId }) => experimentEnabled(orgId, environment, "sites"));
    if (!enabled) {
      return { ok: false as const, reason: "Sites are an experimental feature that is off for this workspace. A workspace admin can turn them on in Settings, Experimental." } satisfies Failure;
    }

    if (input.action === "list") {
      const sites = await withOrgScope(ctx, async ({ orgId }) => listVisibleSites(orgId, environment, owner, 50));
      return {
        ok: true as const,
        action: "list" as const,
        sites: sites.map((site): SiteSummary => ({
          siteId: site.siteId, title: site.title, url: siteUrl(config, site.slug), version: site.liveVersion,
          owned: site.ownerMemberId === owner, shared: sharedLabel(site)
        }))
      };
    }

    if (input.action === "restore") {
      if (input.siteId === undefined || input.version === undefined) return { ok: false as const, reason: "restore needs siteId and version." } satisfies Failure;
      return withOrgScope(ctx, async ({ orgId }) => {
        const site = await getSite(orgId, environment, input.siteId!);
        if (site === null || site.ownerMemberId !== owner) return { ok: false as const, reason: "No site of theirs has that id." } satisfies Failure;
        const target = await getSiteVersion(orgId, environment, site.siteId, input.version!);
        if (target === null || target.state !== "ready" || target.deploymentId === null || site.vercelProjectId === null) {
          return { ok: false as const, reason: "That version was never published successfully." } satisfies Failure;
        }
        const projectId = site.vercelProjectId;
        const deploymentId = target.deploymentId;
        try {
          await withSiteLiveLock(orgId, environment, site.siteId, async () => {
            await promoteSiteDeployment(config, projectId, deploymentId);
            await setLiveSiteVersion(orgId, environment, site.siteId, target.version);
          });
        } catch (cause) {
          console.warn("site restore failed", { siteId: site.siteId, status: cause instanceof VercelSitesError ? cause.status : undefined });
          return { ok: false as const, reason: "The hosting service did not restore it. Try again shortly." } satisfies Failure;
        }
        return { ok: true as const, action: "restore" as const, siteId: site.siteId, title: site.title, url: siteUrl(config, site.slug), version: target.version, shared: sharedLabel(site) };
      });
    }

    if (input.path === undefined) return { ok: false as const, reason: "publish needs the site folder path." } satisfies Failure;
    if (!ctx.callId || !ctx.session.turn?.id) throw new Error("site call identity missing");
    const origin = consoleOrigin();
    if (origin === null) return { ok: false as const, reason: "Publishing sites is not set up on this deployment." } satisfies Failure;

    const sandbox = await ctx.getSandbox();
    const root = input.path.startsWith("/") ? input.path : `/workspace/${input.path}`;
    // Skipped folders are pruned before the cap, so they cannot crowd real files out of it.
    const listing = await sandbox.run({
      command: `cd ${quote(root)} && find . \\( -name node_modules -o -name .git \\) -prune -o -type f -printf '%s\\t%p\\n' | head -n ${String(SITE_FILE_LIMIT * 2 + 1)}`
    });
    if (listing.exitCode !== 0) return { ok: false as const, reason: `${input.path} is not a folder in your sandbox.` } satisfies Failure;
    const sizes = new Map<string, number>();
    for (const line of listing.stdout.split("\n")) {
      const tab = line.indexOf("\t");
      if (tab > 0) sizes.set(line.slice(tab + 1).replace(/^\.\//, ""), Number(line.slice(0, tab)));
    }
    const listed = [...sizes.keys()];
    if (listed.length > SITE_FILE_LIMIT * 2) return { ok: false as const, reason: `A site can have at most ${String(SITE_FILE_LIMIT)} files.` } satisfies Failure;
    const paths = listed.filter((line) => !skippedSitePath(line));
    if (!paths.includes("index.html")) return { ok: false as const, reason: "The folder needs an index.html at its top." } satisfies Failure;
    if (paths.length > SITE_FILE_LIMIT) return { ok: false as const, reason: `A site can have at most ${String(SITE_FILE_LIMIT)} files.` } satisfies Failure;
    const problem = paths.map(siteFileProblem).find((value) => value !== null);
    if (problem) return { ok: false as const, reason: problem } satisfies Failure;
    // Sizes come from the listing, so an oversized file is refused before it is read.
    const oversized = paths.find((path) => (sizes.get(path) ?? 0) > SITE_FILE_BYTE_LIMIT);
    if (oversized !== undefined) return { ok: false as const, reason: `${oversized} is over 10MB.` } satisfies Failure;
    if (paths.reduce((sum, path) => sum + (sizes.get(path) ?? 0), 0) > SITE_TOTAL_BYTE_LIMIT) {
      return { ok: false as const, reason: "A site can be at most 50MB." } satisfies Failure;
    }
    const files: SiteFile[] = [];
    let total = 0;
    for (const path of paths) {
      const bytes = await sandbox.readBinaryFile({ path: `${root.replace(/\/+$/, "")}/${path}` });
      if (bytes === null) return { ok: false as const, reason: `${path} could not be read.` } satisfies Failure;
      if (bytes.byteLength > SITE_FILE_BYTE_LIMIT) return { ok: false as const, reason: `${path} is over 10MB.` } satisfies Failure;
      total += bytes.byteLength;
      if (total > SITE_TOTAL_BYTE_LIMIT) return { ok: false as const, reason: "A site can be at most 50MB." } satisfies Failure;
      files.push(siteFile(path, bytes));
    }
    const digest = siteDigest(files);
    const turnId = ctx.session.turn.id;
    const callId = ctx.callId;

    return withOrgScope(ctx, async ({ orgId }) => {
      let site: Site | null;
      if (input.siteId !== undefined) {
        site = await getSite(orgId, environment, input.siteId);
        if (site === null || site.ownerMemberId !== owner) return { ok: false as const, reason: "No site of theirs has that id. Leave siteId out to make a new site." } satisfies Failure;
      } else {
        // Derived from the call, so a retried call reuses the site it made.
        const identity = createHash("sha256").update(`${orgId}\0${ctx.session.id}\0${turnId}\0${callId}`).digest("hex");
        const title = (input.title ?? "Site").trim() || "Site";
        site = await createSite({
          orgId, environment, siteId: `site_${identity.slice(0, 20)}`, slug: siteSlug(title, identity.slice(20, 26)),
          title, ownerMemberId: owner, sourceSessionId: ctx.session.id
        });
      }
      const version = await reserveSiteVersion({
        orgId, environment, siteId: site.siteId, sourceSessionId: ctx.session.id, turnId, callId, digest, files: files.length, bytes: total
      });
      const result = { ok: true as const, action: "publish" as const, siteId: site.siteId, title: site.title, url: siteUrl(config, site.slug), version: version.version, shared: sharedLabel(site) };
      const goLive = async (projectId: string, deploymentId: string) =>
        publishSiteVersionLive(orgId, environment, site.siteId, version.version, () => promoteSiteDeployment(config, projectId, deploymentId));
      try {
        if (version.state === "ready") {
          if (site.vercelProjectId !== null && version.deploymentId !== null) await goLive(site.vercelProjectId, version.deploymentId);
          return result;
        }
        const projectId = await ensureSiteProject(config, {
          siteId: site.siteId, orgId, slug: site.slug,
          openUrl: `${origin}/sites/${encodeURIComponent(site.siteId)}/open?org=${encodeURIComponent(orgId)}`
        }, site.vercelProjectId);
        if (site.vercelProjectId === null) await setSiteProject(orgId, environment, site.siteId, projectId);
        let deploymentId = version.deploymentId;
        if (deploymentId === null) {
          deploymentId = await createSiteDeployment(config, { projectId, siteId: site.siteId, version: version.version, files });
          await recordSiteDeployment(orgId, environment, site.siteId, version.version, deploymentId);
        }
        const deployment = await waitForSiteDeployment(config, deploymentId);
        await finishSiteVersion({ orgId, environment, siteId: site.siteId, version: version.version, deploymentId: deployment.id, state: deployment.state });
        if (deployment.state !== "ready") return { ok: false as const, reason: "The hosting service could not publish these files. Check them and try again." } satisfies Failure;
        await goLive(projectId, deployment.id);
      } catch (cause) {
        console.warn("site publish failed", { siteId: site.siteId, version: version.version, status: cause instanceof VercelSitesError ? cause.status : undefined, code: cause instanceof VercelSitesError ? cause.code : undefined });
        return { ok: false as const, reason: "Publishing failed at the hosting service. Retry the publish." } satisfies Failure;
      }
      return result;
    });
  },
  toModelOutput(output) {
    if (!output.ok) return toolOutput.text(`Nothing was published: ${output.reason}`);
    if (output.action === "list") {
      if (output.sites.length === 0) return toolOutput.text("They have no sites yet.");
      return toolOutput.text(output.sites.map((site) =>
        `${site.title} (siteId ${site.siteId}, ${site.url}, version ${String(site.version ?? "none")}, ${site.owned ? "theirs" : "shared with them"}, ${site.shared})`
      ).join("\n"));
    }
    return toolOutput.text(
      `${output.title} version ${String(output.version)} is live at ${output.url} (siteId ${output.siteId}). It is ${output.shared === "private" ? "private to them" : `shared with ${output.shared === "workspace" ? "the workspace" : "chosen members"}`}. ` +
      "A card with Open and Share is in the chat. Give them the link; only people it is shared with who sign in to Puffle can open it."
    );
  }
});
