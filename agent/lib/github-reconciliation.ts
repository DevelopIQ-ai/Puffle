type InstallationIdentity = { installationId: string };

/** Refresh every installation even when another installation fails. */
export async function refreshGitHubInstallationsIndependently<T extends InstallationIdentity>(
  installations: readonly T[],
  refresh: (installation: T) => Promise<void>,
  onFailure: (installation: T, cause: unknown) => void
): Promise<void> {
  for (const installation of installations) {
    try {
      await refresh(installation);
    } catch (cause) {
      onFailure(installation, cause);
    }
  }
}

/** Only remove Executor credentials after the matching durable row is gone. */
export function removedGitHubInstallationIds(
  before: readonly InstallationIdentity[],
  after: readonly InstallationIdentity[]
): string[] {
  const retained = new Set(after.map((installation) => installation.installationId));
  return before
    .filter((installation) => !retained.has(installation.installationId))
    .map((installation) => installation.installationId);
}
