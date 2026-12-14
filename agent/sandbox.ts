import {
  DefaultSandbox,
  defineSandbox,
  type SandboxEnvironment,
  type SandboxSession
} from "eve/sandbox";
import { JustBashSandbox } from "eve/sandbox/just-bash";
import { DockerSandbox } from "eve/sandbox/docker";
import { codingBenchProfile, prepareCodingBenchSandbox } from "./lib/coding-bench.ts";
import {
  defineSandboxProvider,
  type SandboxJson,
  type SandboxProviderImplementation
} from "eve/sandbox/provider";
import { sessionComputerOwner } from "@puffle/memory";
import {
  computeBackend,
  type ComputeBackendOptions,
  type ComputeBillingPolicy,
  type ComputeFallbackProvider
} from "./lib/compute-backend";
import { resolveSandboxBackendChoice } from "./lib/sandbox-backend";
import { resolveSandboxBackendScope, sessionComputerIdentity } from "./lib/sandbox-scope";
import { restoreDeliveredFiles } from "./lib/computer-file-restore.ts";
import { initializeSandboxSession } from "./lib/sandbox-session-bootstrap";
import { sessionComputerCutoverActiveFor } from "./lib/session-computer-cutover";
import { computeMeter } from "./lib/edition";
import { withTenantBillingScope } from "./lib/tenant-billing";
import { resolveComputePolicy } from "./lib/direct-computer-billing";
import { daytonaFallbackIncident } from "./lib/daytona-fallback-alert";
import { productionIncidentsEnabled, reportErrorIncident } from "./lib/production-incident";
import { givenValueKeepMinutes, loadComputerEnvironment, storeReads } from "./lib/computer-env";
import { sessionIdlePolicy } from "./lib/computer";


// eve keeps the provider runtime on the environment under this well-known
// symbol. The fallback delegates through it because a provider
// implementation cannot open another environment's sandbox itself.
const PROVIDER_RUNTIME = Symbol.for("eve.sandbox-provider-runtime");

type EnvironmentProviderRuntime = {
  readonly implementation: SandboxProviderImplementation<
    object | undefined,
    SandboxJson,
    SandboxJson,
    object
  >;
  readonly providerName: string;
};

function fallbackProvider(environment: SandboxEnvironment): ComputeFallbackProvider {
  const runtime = Reflect.get(environment, PROVIDER_RUNTIME) as EnvironmentProviderRuntime | undefined;
  if (runtime === undefined) {
    throw new Error("sandbox environment does not expose a provider runtime");
  }
  return runtime;
}

const PuffleComputeSandbox = defineSandboxProvider({
  name: "daytona",
  environment: (options: ComputeBackendOptions) => computeBackend(options)
});

/**
 * The agent's isolated shell. `PUFFLE_SANDBOX_BACKEND` picks one environment
 * for the whole deployment (see sandbox-backend.ts). Under `daytona`, a
 * verified session in an organization named in PUFFLE_COMPUTER_ORGS gets one
 * retained Daytona computer, recovered by its exact session identity while the
 * stopped-retention window remains, and a verified session that is refused a
 * computer fails with the reason instead of quietly running on a throwaway
 * machine that forgets its files. Only a session with no verified organization
 * (an internal schedule, for instance) falls back to the default provider.
 * Production reports each admitted fallback through the operator incident
 * channel. Under `vercel`, every chat runs on the default environment, which
 * is Vercel Sandbox when hosted and the best local runtime (docker, then
 * microsandbox, then just-bash) otherwise. A computer is paid compute, so
 * durable session ownership is verified before it can be selected.
 */
function selectEnvironment(): SandboxEnvironment {
  if (codingBenchProfile !== undefined) {
    return DockerSandbox.image(codingBenchProfile.image, { pullPolicy: "never", prepare: prepareCodingBenchSandbox });
  }
  const choice = resolveSandboxBackendChoice();
  if (choice === "justbash") return JustBashSandbox.environment();
  const fallback = DefaultSandbox.environment();
  if (choice === "vercel") return fallback;
  const billing = computeMeter.backend;

  return PuffleComputeSandbox.environment({
    initializeSession: initializeSandboxSession,
    resolveScope: (input) => resolveSandboxBackendScope(input),
    resolveComputerIdentity: async (candidate) => {
      const owner = await sessionComputerOwner(candidate.sessionId);
      if (owner === null || owner.tenantId !== candidate.orgId) return null;
      const active = await sessionComputerCutoverActiveFor(owner.tenantId).catch(() => false);
      if (!active) return null;
      return sessionComputerIdentity(owner.tenantId, candidate.sessionId, owner.generation);
    },
    validateScope: async (orgId: string) => { await withTenantBillingScope(orgId, async () => undefined); },
    restoreFiles: async (identity, session) => {
      const restored = await restoreDeliveredFiles(identity, session);
      if (restored.length > 0) console.info(JSON.stringify({ puffle_computer_files_restored: true, sessionId: identity.sessionId, files: restored.length }));
    },
    resolvePolicy: resolveComputePolicy,
    commandEnvironment: async (identity) => {
      try {
        return await loadComputerEnvironment(identity.orgId, identity.sessionId, (work) => withTenantBillingScope(identity.orgId, work),
          Date.now(), storeReads(givenValueKeepMinutes(sessionIdlePolicy())));
      } catch (error) {
        // Without the store there is no telling which values this session's
        // files may hold, so nothing runs or is read rather than risk showing
        // one. A recent successful read is reused, so a short blip rarely gets here.
        console.error("[sandbox] computer environment variables could not be opened", error instanceof Error ? error.name : "unknown");
        throw new Error("Workspace environment variables could not be checked, so this did not run. Try again in a moment.");
      }
    },
    fallback: fallbackProvider(fallback),
    allowFallback: (_input, reason, resolution) => {
      // Live route auth and recovered computer metadata both name a verified
      // organization session; only a session with neither may use the fallback.
      if (resolution.identity === undefined) return true;
      console.error(
        `[sandbox] refusing throwaway fallback for ${resolution.source} session ${resolution.identity.sessionId}: ${reason}`
      );
      return false;
    },
    onFallback: async (input, reason, resolution) => {
      if (resolution.identity !== undefined || !productionIncidentsEnabled()) return;
      try {
        const reported = await reportErrorIncident(daytonaFallbackIncident(input, reason, resolution));
        if (!reported) console.warn("[sandbox] Daytona fallback could not be recorded for operator alerting");
      } catch {
        console.warn("[sandbox] Daytona fallback could not be recorded for operator alerting");
      }
    },
    billing
  });
}

// The compiler records the named `environment` export as this sandbox's
// provider environment, so every session shares the same one and its prepared
// artifacts resolve.
export const environment = selectEnvironment();

export default defineSandbox(() => codingBenchProfile === undefined
  ? environment.open()
  : environment.open({ networkPolicy: "deny-all" }));
