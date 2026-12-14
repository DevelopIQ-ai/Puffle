import { createHash } from "node:crypto";
import { privateConnectionName } from "./private-connections.ts";

export function githubInstallationNameTail(installationId: string): string {
  return /^\d{1,52}$/u.test(installationId)
    ? installationId
    : createHash("sha256").update(installationId).digest("hex").slice(0, 32);
}

export function githubPersonalNameTail(installationId: string): string {
  return BigInt(`0x${createHash("sha256").update(installationId).digest("hex").slice(0, 12)}`)
    .toString()
    .padStart(15, "0");
}

/** One naming rule shared by runtime renewal and trusted migration planning. */
export function githubExecutorConnectionName(
  installationId: string,
  audience: { shared: true } | { shared: false; member: string } = { shared: true },
): string {
  if (audience.shared) return `installation${githubInstallationNameTail(installationId)}`;
  return `${privateConnectionName(audience.member)}a${githubPersonalNameTail(installationId)}`;
}
