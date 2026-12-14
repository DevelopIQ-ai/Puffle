/**
 * The connector runner's deployment configuration, resolved from env.
 *
 * Every path that opens the embedded Executor (run invocations, connection
 * operations, and the console's workspace provisioning gate) resolves the
 * runner through this one function so the whole deployment agrees on what
 * "configured" means. When readers disagreed, a workspace looked provisioned
 * while every plugin call failed on the runner.
 *
 * The values authorize compute only; they carry no tenant identity.
 */
export interface ConnectorRunnerConfig {
  /** The runner Worker's https origin (loopback http in development). */
  readonly url: string;
  /** The runner's bearer token. */
  readonly token: string;
  /** Use the runner's on-demand build transport (invokeLazy). */
  readonly lazyBuilds: boolean;
}

/**
 * The runner configuration, or null when this deployment cannot run connectors
 * at all. The gate applies the transport's own origin rule (https, or loopback
 * http for the local runner) so an unusable origin reports as a configuration
 * failure up front instead of dying inside the first call.
 */
export function connectorRunnerConfig(env: NodeJS.ProcessEnv = process.env): ConnectorRunnerConfig | null {
  const url = env.PUFFLE_EXECUTOR_RUNNER_URL?.trim();
  const token = env.PUFFLE_EXECUTOR_RUNNER_TOKEN?.trim();
  if (!url || !token) return null;
  try {
    const origin = new URL(url);
    const loopback = origin.hostname === "127.0.0.1" || origin.hostname === "localhost";
    if (origin.protocol !== "https:" && !loopback) return null;
  } catch {
    return null;
  }
  return { url, token, lazyBuilds: env.PUFFLE_EXECUTOR_RUNNER_LAZY_BUILDS?.trim() === "1" };
}

/** Whether this deployment can reach a correctly configured connector runner. */
export function connectorRunnerConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return connectorRunnerConfig(env) !== null;
}
