export interface DeploymentVersion {
  commit: string;
  environment: string;
}

const LOCAL_COMMIT = "local";

/**
 * A tab's bundle carries the commit that was live when it was built; the server
 * answers with the commit of the deployment serving the request. A mismatch
 * means a newer deploy landed after this tab loaded and its code is stale.
 */
export function isStaleDeployment(
  localCommit: string,
  remote: DeploymentVersion | null
): boolean {
  if (remote === null || remote.environment === "development") return false;
  if (localCommit === "" || localCommit === LOCAL_COMMIT) return false;
  if (remote.commit === "" || remote.commit === LOCAL_COMMIT) return false;
  return remote.commit !== localCommit;
}

const CHUNK_FAILURE_PATTERNS = [
  /ChunkLoadError/i,
  /Loading chunk [\w.-]+ failed/i,
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Importing a module script failed/i
];

/**
 * After a redeploy, a long-lived tab can navigate to a route whose chunks no
 * longer exist under its old build id. Browsers surface that as a dynamic
 * import failure; the only recovery is a full reload onto the new build.
 */
export function isChunkLoadFailure(error: unknown): boolean {
  const text =
    error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return CHUNK_FAILURE_PATTERNS.some((pattern) => pattern.test(text));
}
