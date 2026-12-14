import { createHash } from "node:crypto";

/**
 * The retired personal disk, kept only so the files on it can still be found.
 *
 * Every computer used to mount its person's Daytona volume at `/mnt/workspace`.
 * Computers no longer mount one, and nothing creates one: a file meant to
 * outlast a chat is saved to a drive, which people can see, share and reach
 * without a computer. The volumes that already exist are not deleted, and their
 * files stay where they are until a migration moves them into drives.
 *
 * That migration has to find each person's volume, and the name is the only way
 * to: it is a digest of the verified tenant and the verified clerk principal
 * recorded for the session, so it cannot be read back into a person. This file
 * keeps that derivation exactly as it was. Changing it would orphan every
 * volume, so it changes only together with a migration that has already moved
 * their files.
 */
export const WORKSPACE_MOUNT_PATH = "/mnt/workspace";

const WORKSPACE_VOLUME_IDENTITY_VERSION = 1;
const DIGEST_LENGTH = 32;

/**
 * The provider name of one person's disk in one organization.
 *
 * Hashed rather than spelled out because a disk name is visible in the
 * provider console to everyone with the deployment's api key, and a clerk user
 * id there is more about a customer's staff than that console needs to say.
 */
export function workspaceVolumeName(orgId: string, principalId: string): string {
  if (orgId.length === 0 || orgId.length > 200) throw new Error("invalid disk organization id");
  if (principalId.length === 0 || principalId.length > 200) throw new Error("invalid disk principal id");
  const material = [WORKSPACE_VOLUME_IDENTITY_VERSION, orgId, principalId].join("\u0000");
  const digest = createHash("sha256").update(material).digest("hex").slice(0, DIGEST_LENGTH);
  return `disk-v${WORKSPACE_VOLUME_IDENTITY_VERSION}-${digest}`;
}
