import type { ComputeBackendOptions, ComputeBillingPolicy } from "./compute-backend.ts";
import { closeComputeActivity, lastComputeActivity, openComputeActivity, touchComputeActivity } from "@puffle/memory";
import { computeIdleMilliseconds } from "./computer-idle.ts";
import type { SessionComputerIdentity } from "./sandbox-scope.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";

export type ComputeMeterAuthorization =
  | { readonly kind: "authorized"; readonly created: boolean }
  | { readonly kind: "extension_denied"; readonly error: Error };

/**
 * Measures how long each session computer runs. Hosted Puffle charges for it
 * through the edition's meter; self-host installs one that records nothing.
 */
export interface ComputeMeter {
  resolvePolicy(orgId: string, options?: { fresh?: boolean }): Promise<ComputeBillingPolicy>;
  /** Opens or reuses the computer's period. True when this call opened it. */
  synchronize(identity: SessionComputerIdentity, now: Date): Promise<boolean>;
  authorizeBrowser(identity: SessionComputerIdentity, now: Date, authorizeCreated: boolean): Promise<ComputeMeterAuthorization>;
  lastActivity(identity: SessionComputerIdentity): Promise<Date | null>;
  touch(identity: SessionComputerIdentity): Promise<void>;
  close(identity: SessionComputerIdentity, boundary?: Date): Promise<void>;
  /** The provider lifecycle hooks the compute backend calls, keyed by org and computer. */
  readonly backend?: ComputeBackendOptions["billing"];
}

const UNMETERED_POLICY: ComputeBillingPolicy = Object.freeze({ mode: "meter-only" as const, revision: 0, deploymentBypass: true as const });

export const unmeteredCompute: ComputeMeter = {
  resolvePolicy: async () => UNMETERED_POLICY,
  synchronize: async () => false,
  authorizeBrowser: async () => ({ kind: "authorized", created: false }),
  lastActivity: async () => null,
  touch: async () => undefined,
  close: async () => undefined
};

type TenantScope = <T>(orgId: string, work: () => Promise<T>) => Promise<T>;

/**
 * Self-host charges nothing, but the console and the agent each hold the same
 * computer, so its last use still has to be shared through the tenant database.
 * Otherwise one process puts the computer to sleep while the other is using it.
 */
export function recordedComputeActivity(scope: TenantScope = (orgId, work) => withTenantBillingScope(orgId, work)): ComputeMeter {
  const open = (identity: SessionComputerIdentity, now: Date) =>
    scope(identity.orgId, () => openComputeActivity(identity.orgId, identity.machineKey, now, computeIdleMilliseconds()));
  return {
    resolvePolicy: async () => UNMETERED_POLICY,
    synchronize: open,
    authorizeBrowser: async (identity, now) => ({ kind: "authorized", created: await open(identity, now) }),
    lastActivity: (identity) => scope(identity.orgId, () => lastComputeActivity(identity.orgId, identity.machineKey)),
    touch: (identity) => scope(identity.orgId, () => touchComputeActivity(identity.orgId, identity.machineKey)),
    close: (identity, boundary) => scope(identity.orgId, () => closeComputeActivity(identity.orgId, identity.machineKey, boundary))
  };
}
