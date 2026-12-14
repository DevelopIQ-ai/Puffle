import { createHash } from "node:crypto";
import type { TenantExecutor } from "@puffle/executor";
import type {OrgCaller} from "./org.ts";
import {claimFreshMigrationProfile,completeFreshMigrationProfile} from "./executor-v2-fresh-profile.ts";
import { ConnectionOperationError, connectionFailure } from "./connection-errors.ts";

type Profiles = TenantExecutor["executor"]["apps"]["profiles"];

/** Reuse retries, but never reuse a profile that an earlier disconnect removed. */
export async function createV2ConnectionProfile(
  executor: Pick<TenantExecutor["executor"], "apps">,
  input: Parameters<Profiles["create"]>[0],
  provenance?:{caller:OrgCaller;connector:string}
): ReturnType<Profiles["create"]> {
  let idempotencyKey = input.idempotencyKey;
  const seen = new Set<string>();
  for (;;) {
    const claim=provenance?await claimFreshMigrationProfile(provenance.caller,provenance.connector,{...input,idempotencyKey}):null;
    const profile = await executor.apps.profiles.create({ ...input, idempotencyKey });
    if (profile.status === "removing" || !profile.enabled && profile.status !== "removed") {
      throw new ConnectionOperationError(connectionFailure("conflict"));
    }
    if (profile.status !== "removed") {if(claim)await completeFreshMigrationProfile(claim,profile.id);return profile;}
    if (seen.has(profile.id)) throw new ConnectionOperationError(connectionFailure("conflict"));
    seen.add(profile.id);
    // The tombstone is durable. Concurrent reconnects and lost-response retries
    // derive the same successor key without reactivating a deleted account.
    idempotencyKey = `puffle-reconnect-${createHash("sha256")
      .update(JSON.stringify([input.idempotencyKey, profile.id])).digest("hex")}`;
  }
}
