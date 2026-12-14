import {
  claimUserModelConnectionAttempt, completeUserModelConnectionAttempt,
  expireUserModelConnectionAttempts, finishUserModelConnectionAttempt,
  heartbeatUserModelConnectionAttempt, publishUserModelConnectionChallenge,
  stageUserModelConnectionSecret
} from "@puffle/memory";
import { defineSchedule, type ScheduleRunHandler } from "eve/schedules";
import { CodexLoginCapacity, type CodexLoginRepository } from "../lib/codex-device-login.ts";
import { controlPlaneModelSecretStoreFor } from "../lib/codex-secret-store.ts";
import { runChatGptDeviceLogin } from "../lib/chatgpt-device-login.ts";

const leaseMs = 30_000;
const capacity = new CodexLoginCapacity(readPositiveInteger("PUFFLE_CODEX_LOGIN_CONCURRENCY", 4));

const repository: CodexLoginRepository = {
  stage: stageUserModelConnectionSecret,
  heartbeat: heartbeatUserModelConnectionAttempt,
  publish: publishUserModelConnectionChallenge,
  complete: completeUserModelConnectionAttempt,
  finish: finishUserModelConnectionAttempt
};

export const runCodexLogins: ScheduleRunHandler = async () => processCodexLogins();

/** A member-triggered wake may process only that verified person's account. */
export async function runCodexLoginsForPrincipal(principalId: string): Promise<void> {
  if (!principalId?.trim()) throw new Error("Codex worker principal is required");
  await processCodexLogins(principalId);
}

async function processCodexLogins(principalId?: string): Promise<void> {
  // A ceremony whose worker lost its invocation leaves a nonterminal attempt,
  // and the owner then waits on a challenge nobody is producing. Retire those
  // first so the console can offer a retry instead of a spinner.
  await expireUserModelConnectionAttempts(principalId);
  // A person's running ceremony picks up their next attempt when it ends, so
  // a wake for them now leaves that attempt unclaimed rather than leasing it
  // to a slot it cannot have.
  if (!capacity.available || (principalId !== undefined && capacity.holds(principalId))) return;
  const attempt = await claimUserModelConnectionAttempt({ workerId: workerId(), leaseMs,
    ...(principalId === undefined ? {} : { principalId }) });
  if (!attempt?.leaseToken) return;
  try {
    await capacity.run(attempt.principalId, () => runChatGptDeviceLogin({
      attemptId: attempt.attemptId, principalId: attempt.principalId, generation: attempt.generation,
      expiresAt: attempt.expiresAt, leaseToken: attempt.leaseToken!
    }, repository, controlPlaneModelSecretStoreFor(attempt.provider), { leaseMs }));
  } finally {
    // Starting another sign-in cancels this one; the newer attempt is waiting.
    if (!capacity.holds(attempt.principalId)) await processCodexLogins(attempt.principalId);
  }
}

function workerId(): string { return `${process.env.HOSTNAME?.trim() || "puffle"}:${process.pid}`; }
function readPositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

export default defineSchedule({
  cron: "*/5 * * * *",
  async run(args) {
    // Error level so the log drain delivers it: a hung invocation emits nothing
    // else, and the missing "finished" names the schedule that died.
    console.error("codex-logins: schedule started");
    try {
      await runCodexLogins(args);
    } finally {
      console.error("codex-logins: schedule finished");
    }
  }
});
