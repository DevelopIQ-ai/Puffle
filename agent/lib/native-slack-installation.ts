import { assertPreviewSlackSlotAdmission, channelSecretForTenant, hasChannelSecret, listBindings } from "@puffle/memory";

export class NativeSlackInstallationUnavailableError extends Error {
  constructor() {
    super("The Preview Slack installation is unavailable. Wait for its deployment or slot assignment to recover, then retry.");
  }
}

/** Preview credentials belong to the currently assigned deployment, never a
 * regular installation shared by all slots in the test Slack workspace. */
async function previewInstallation(orgId?: string) {
  if (process.env.VERCEL_ENV !== "preview") return null;
  const { previewSlackRuntime } = await import("../channels/slack.ts");
  const runtime = previewSlackRuntime(process.env);
  if (runtime.kind === "none") return null;
  if (runtime.kind !== "complete" || (orgId !== undefined && runtime.identity.tenantId !== orgId)
    || !await assertPreviewSlackSlotAdmission(runtime.identity).catch(() => false)) {
    throw new NativeSlackInstallationUnavailableError();
  }
  return runtime.identity;
}

export const nativeSlackBindings: typeof listBindings = async orgId => {
  const preview = await previewInstallation(orgId);
  return preview === null ? listBindings(orgId) : [{ channel: "slack", externalId: preview.teamId }];
};

export const hasNativeSlackCredential: typeof hasChannelSecret = async (channel, externalId) => {
  const preview = await previewInstallation();
  return preview === null ? hasChannelSecret(channel, externalId)
    : channel === "slack" && externalId.toLowerCase() === preview.teamId.toLowerCase();
};

export const nativeSlackCredentialForTenant: typeof channelSecretForTenant = async (channel, externalId, orgId) => {
  const preview = await previewInstallation(orgId);
  if (preview === null) return channelSecretForTenant(channel, externalId, orgId);
  if (channel !== "slack" || externalId.toLowerCase() !== preview.teamId.toLowerCase()) return null;
  const { previewSlackTokenForIdentity } = await import("../channels/slack.ts");
  return previewSlackTokenForIdentity(preview).catch(() => { throw new NativeSlackInstallationUnavailableError(); });
};
