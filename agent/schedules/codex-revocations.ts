import * as memory from "@puffle/memory";
import { defineSchedule, type ScheduleRunHandler } from "eve/schedules";
import { runCodexRevocation, type CodexRevocationRepository } from "../lib/codex-revocation.ts";
import { controlPlaneModelSecretStoreFor } from "../lib/codex-secret-store.ts";
import { bounded, DEFAULT_TENANT_SWEEP_DEADLINE_MS } from "../lib/tenant-sweep.ts";

const JOB = "codex-revocations";

const { claimUserModelConnectionRevocation, finishUserModelConnectionRevocation,
  heartbeatUserModelConnectionRevocation } = memory;
const leaseMs = 30_000;

const repository: CodexRevocationRepository = {
  heartbeat: heartbeatUserModelConnectionRevocation,
  finish: finishUserModelConnectionRevocation
};

export const runCodexRevocations: ScheduleRunHandler = async () => runCodexRevocationSchedule();

/**
 * The cron path's claim+process unit under a deadline: the claim hits the
 * control plane, and a stall there would otherwise hang the whole invocation
 * silently. A skipped claim is reclaimed by the next tick once the lease
 * expires, and the member-triggered path below is deliberately not bounded.
 */
export async function runCodexRevocationSchedule(dependencies: {
  process?: () => Promise<void>;
  deadlineMs?: number;
  log?: (line: string) => void;
} = {}): Promise<void> {
  const deadlineMs = dependencies.deadlineMs ?? DEFAULT_TENANT_SWEEP_DEADLINE_MS;
  const log = dependencies.log ?? console.error;
  const outcome = await bounded(dependencies.process ?? (() => processCodexRevocations()), deadlineMs);
  if (outcome === "timeout") {
    log(`${JOB}: claim+process skipped timeout after ${Math.round(deadlineMs / 1000)}s`);
  }
}

/** Global queue draining belongs to cron, never an ordinary member request. */
export async function runCodexRevocationsForPrincipal(principalId: string): Promise<void> {
  if (!principalId?.trim()) throw new Error("Codex worker principal is required");
  await processCodexRevocations(principalId);
}

async function processCodexRevocations(principalId?: string): Promise<void> {
  const revocation = await claimUserModelConnectionRevocation({ workerId: workerId(), leaseMs,
    ...(principalId === undefined ? {} : { principalId }) });
  if (!revocation?.leaseToken) return;
  if (!revocation.secretLocator) {
    await finishUserModelConnectionRevocation({
      revocationId: revocation.revocationId,
      leaseToken: revocation.leaseToken,
      generation: revocation.generation,
      success: true,
      lastErrorCode: null
    });
    return;
  }
  await runCodexRevocation({
    revocationId: revocation.revocationId,
    principalId: revocation.principalId,
    generation: revocation.generation,
    secretLocator: revocation.secretLocator,
    leaseToken: revocation.leaseToken
  }, repository, controlPlaneModelSecretStoreFor(revocation.provider), {}, leaseMs);
}

function workerId(): string { return `${process.env.HOSTNAME?.trim() || "puffle"}:${process.pid}`; }

export default defineSchedule({
  cron: "* * * * *",
  async run(args) {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and this line names the schedule that was running when it died.
    console.error(`${JOB}: schedule started`);
    try {
      await runCodexRevocations(args);
    } finally {
      console.error(`${JOB}: schedule finished`);
    }
  }
});
