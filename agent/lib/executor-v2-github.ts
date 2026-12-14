/** Trusted GitHub App credentials in the tenant's embedded executor. */
import { accountOwnerForSubject, connectorAppBySlug, subjectProfiles } from "@puffle/executor";
import { replaceMigratedGitHubRenewal } from "./executor-v2-github-renewal.ts";
import { createV2ConnectionProfile } from "./executor-v2-profile.ts";
import { deployV2Template, openEmbeddedExecutor, v2ConnectorTemplate, v2ProfileIdempotencyKey } from "./executor-v2-connections.ts";
import { memberId, type OrgCaller } from "./org.ts";
import type { ConnectionAudience, KeySaved } from "./executor.ts";

export { GITHUB_V2_BINDING } from "./github-connection-binding.ts";

function subjectFor(caller: OrgCaller, audience: ConnectionAudience): string {
  if (audience.shared) return "org";
  if (caller.principalType !== "user" || audience.member !== memberId(caller)) {
    throw new Error("GitHub personal connection requires its verified member.");
  }
  return audience.member;
}

/** Existence checks never list another member's profiles or open credentials. */
export async function githubV2ConnectionLive(caller: OrgCaller, audience: ConnectionAudience, name: string): Promise<boolean> {
  const subject = subjectFor(caller, audience);
  const executor = await openEmbeddedExecutor(caller);
  if (!executor) return false;
  try {
    const app = await connectorAppBySlug(executor.executor, "github");
    if (!app) return false;
    return (await subjectProfiles(executor.executor, app.id, subject)).some(profile =>
      profile.subject === subject && profile.name === name && profile.status !== "removed"
      && Object.values(profile.accounts).some(selection => typeof selection === "string" ? selection.length > 0 : selection.length > 0));
  } finally { await executor.close(); }
}

/** Callback creates a profile; renewal must only replace an existing account. */
export async function saveGitHubV2Installation(
  caller: OrgCaller,
  input: { token: string; expiresAt: number; accountLabel: string | null },
  audience: ConnectionAudience,
  name: string,
  assertLease: () => Promise<void>,
  requireExisting = false
): Promise<KeySaved> {
  if (!Number.isFinite(input.expiresAt) || input.expiresAt <= Date.now() + 60_000) {
    return { status: "failed", message: "GitHub returned an expired installation credential. Start again from Plugins." };
  }
  const subject = subjectFor(caller, audience);
  const executor = await openEmbeddedExecutor(caller);
  if (!executor) return { status: "not_configured" };
  try {
    const template = v2ConnectorTemplate("github");
    if (!template) return { status: "failed", message: "GitHub is not registered by this server." };
    let app = await connectorAppBySlug(executor.executor, "github");
    if (!app && requireExisting) return { status: "failed", message: "The GitHub connection was removed." };
    // Verified callbacks reinstall reviewed source before granting an app token.
    if (!requireExisting) app = await deployV2Template(executor, template);
    if (!app) return { status: "failed", message: "The GitHub connection was removed." };
    const requirement = Object.keys(app.requirements.accounts)[0];
    if (!requirement) throw new Error("GitHub account requirement is missing.");
    let profile = (await subjectProfiles(executor.executor, app.id, subject)).find(profile =>
      profile.subject === subject && profile.name === name && profile.status !== "removed");
    if (!profile && requireExisting) return { status: "failed", message: "The GitHub connection was removed." };
    await assertLease();
    profile ??= await createV2ConnectionProfile(executor.executor, {
      app: app.id as never, owner: app.owner as never, subject, name, accounts: {},
      idempotencyKey: v2ProfileIdempotencyKey("github", app.id, subject, name),
    });
    const selection = profile.accounts[requirement];
    const account = typeof selection === "string" ? selection : selection?.[0];
    if (!account && requireExisting) return { status: "failed", message: "The GitHub connection was removed." };
    await assertLease();
    const owner = accountOwnerForSubject(subject);
    if (requireExisting && account && await replaceMigratedGitHubRenewal(caller,{
      account,profile:profile.id,subject,name,token:input.token,expiresAt:input.expiresAt,
    },assertLease)) {
      const ready=await executor.executor.apps.profiles.reconcile({app:app.id as never,profile:profile.id as never});
      return ready.enabled && ready.status==="ready" ? {status:"connected",account:input.accountLabel??name}
        : {status:"failed",message:"GitHub renewal was saved but its profile is unavailable."};
    }
    const connection = await executor.executor.accountConnections.create({
      owner: owner as never,
      ...(account ? { account: account as never } : {}),
      target: { app: app.id as never, profile: profile.id as never, requirement },
    });
    const saved = await executor.executor.accountConnections.submit({
      connection: connection.id as never, owner: owner as never, method: "apiKey" as never,
      fields: { token: input.token } as never, label: input.accountLabel ?? name,
    });
    if (input.accountLabel) await executor.executor.accounts.update({ account: saved.id as never, owner: owner as never, label: input.accountLabel });
    // This bridge must not report success when the saved installation is unusable.
    const ready = await executor.executor.apps.profiles.reconcile({ app: app.id as never, profile: profile.id as never });
    if (!ready.enabled || ready.status !== "ready") return { status: "failed", message: "GitHub was saved but its tools could not be loaded. Start again from Plugins." };
    return { status: "connected", account: input.accountLabel ?? saved.label ?? null };
  } finally { await executor.close(); }
}
