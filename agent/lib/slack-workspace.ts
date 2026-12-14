import { AsyncLocalStorage } from "node:async_hooks";
import { defineState } from "eve/context";
import type { PreviewSlackSlotId } from "@puffle/memory";

export type SlackChannelIdentity =
  | {
      readonly kind: "generic";
      readonly teamId: string;
      readonly tenantId: string;
    }
  | {
      readonly kind: "preview-slot";
      readonly slotId: PreviewSlackSlotId;
      readonly teamId: string;
      readonly tenantId: string;
      readonly environmentId: string;
      readonly generation: number;
      readonly deploymentId: string;
    };

/**
 * Which Slack identity the current work is about, so every outbound call uses
 * the credentials belonging to the verified inbound route.
 *
 * The webhook carries the identity in an async scope. A turn runs later in a
 * durable workflow step, so its verified auth principal is copied into Eve
 * state at the sandbox boundary before file staging, and by the Slack identity
 * hook for turns that do not open a sandbox.
 */
const scope = new AsyncLocalStorage<SlackChannelIdentity>();

const remembered = defineState<SlackChannelIdentity | null>("puffle.slack.workspace", () => null);

interface SlackAuthPrincipal {
  readonly principalId?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface VerifiedSlackWorkspace {
  readonly teamId: string;
  readonly tenantId: string;
}

const PREVIEW_SLOT_IDS = new Set<PreviewSlackSlotId>(["slot-1", "slot-2", "slot-3", "slot-4"]);

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function slackIdentityOf(value: unknown): SlackChannelIdentity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Partial<SlackChannelIdentity>;
  if (!nonEmptyString(candidate.teamId) || !nonEmptyString(candidate.tenantId)) return undefined;
  if (candidate.kind === "generic") {
    return { kind: "generic", teamId: candidate.teamId, tenantId: candidate.tenantId };
  }
  if (candidate.kind !== "preview-slot") return undefined;
  const generation = candidate.generation;
  if (!PREVIEW_SLOT_IDS.has(candidate.slotId as PreviewSlackSlotId)
    || !nonEmptyString(candidate.environmentId)
    || !Number.isSafeInteger(generation)
    || (generation ?? 0) < 1
    || !nonEmptyString(candidate.deploymentId)) {
    return undefined;
  }
  return {
    kind: "preview-slot",
    slotId: candidate.slotId as PreviewSlackSlotId,
    teamId: candidate.teamId,
    tenantId: candidate.tenantId,
    environmentId: candidate.environmentId,
    generation: generation as number,
    deploymentId: candidate.deploymentId
  };
}

function sameIdentity(left: SlackChannelIdentity | null, right: SlackChannelIdentity): boolean {
  if (left === null || left.kind !== right.kind
    || left.teamId !== right.teamId || left.tenantId !== right.tenantId) return false;
  return left.kind === "generic" || (right.kind === "preview-slot"
    && left.slotId === right.slotId
    && left.environmentId === right.environmentId
    && left.generation === right.generation
    && left.deploymentId === right.deploymentId);
}

/** The service principal for a verified Slack identity. */
export function slackPrincipalId(identity: SlackChannelIdentity | string): string {
  if (typeof identity === "string") return `slack:${identity}`;
  return identity.kind === "generic"
    ? `slack:${identity.teamId}`
    : `slack:preview:${identity.slotId}:${identity.teamId}`;
}

export function teamIdOfPrincipal(principalId: string | undefined): string | undefined {
  if (principalId === undefined || !principalId.startsWith("slack:")) return undefined;
  const parts = principalId.split(":");
  const teamId = parts[1] === "preview" ? parts[3] : parts[1];
  return teamId && teamId.length > 0 ? teamId : undefined;
}

/** Extracts an identity only when its team and tenant agree with verified auth. */
export function verifiedSlackIdentity(
  principal: SlackAuthPrincipal | null | undefined
): SlackChannelIdentity | undefined {
  const teamId = teamIdOfPrincipal(principal?.principalId);
  const tenantId = principal?.attributes?.orgId;
  if (teamId === undefined || !nonEmptyString(tenantId)) return undefined;
  const attributes = principal?.attributes;
  if (attributes?.slackIdentityKind === "preview-slot"
    || principal?.principalId?.startsWith("slack:preview:")) {
    const carried = slackIdentityOf({
      kind: attributes?.slackIdentityKind,
      slotId: attributes?.slackPreviewSlotId,
      teamId,
      tenantId,
      environmentId: attributes?.slackPreviewEnvironmentId,
      generation: Number(attributes?.slackPreviewGeneration),
      deploymentId: attributes?.slackPreviewDeploymentId
    });
    return carried?.kind === "preview-slot" ? carried : undefined;
  }
  return { kind: "generic", teamId, tenantId };
}

/** String-only Eve auth fields that durably reconstruct a Preview identity. */
export function slackIdentityAuthAttributes(
  identity: SlackChannelIdentity
): Readonly<Record<string, string>> {
  if (identity.kind === "generic") return { orgId: identity.tenantId };
  return {
    orgId: identity.tenantId,
    slackIdentityKind: identity.kind,
    slackPreviewSlotId: identity.slotId,
    slackPreviewEnvironmentId: identity.environmentId,
    slackPreviewGeneration: String(identity.generation),
    slackPreviewDeploymentId: identity.deploymentId
  };
}

/** Compatibility projection for callers that only need team and tenant. */
export function verifiedSlackWorkspace(
  principal: SlackAuthPrincipal | null | undefined
): VerifiedSlackWorkspace | undefined {
  const identity = verifiedSlackIdentity(principal);
  return identity === undefined ? undefined : { teamId: identity.teamId, tenantId: identity.tenantId };
}

/** Runs `work` as work about one verified Slack identity. */
export function inSlackIdentity<T>(identity: SlackChannelIdentity, work: () => T): T {
  return scope.run(identity, work);
}

/** Writes the verified identity into durable Eve state for later steps. */
export function rememberSlackIdentity(identity: SlackChannelIdentity): void {
  const current = slackIdentityOf(remembered.get()) ?? null;
  if (sameIdentity(current, identity)) return;
  remembered.update(() => identity);
}

/** Removes stale durable Slack identity when the current event is not Slack. */
export function forgetSlackIdentity(): void {
  const current = remembered.get();
  if (current === null) return;
  remembered.update(() => null);
}

/** Resolves the request-local identity first, then durable turn state. */
export function currentSlackIdentity(): SlackChannelIdentity | undefined {
  const scoped = scope.getStore();
  if (scoped !== undefined) return scoped;
  try {
    return slackIdentityOf(remembered.get());
  } catch {
    return undefined;
  }
}

export async function slackTokenForIdentity(
  identity: SlackChannelIdentity,
  dependencies: {
    genericToken(identity: Extract<SlackChannelIdentity, { kind: "generic" }>): Promise<string>;
    previewToken(identity: Extract<SlackChannelIdentity, { kind: "preview-slot" }>): Promise<string>;
  }
): Promise<string> {
  return identity.kind === "generic"
    ? dependencies.genericToken(identity)
    : dependencies.previewToken(identity);
}

export interface GenericSlackTokenDependencies {
  readonly tenantForBinding: (
    channel: "slack",
    teamId: string
  ) => Promise<{ tenantId: string } | null>;
  readonly channelSecret: (channel: "slack", teamId: string) => Promise<string | null>;
}

/** Preserves generic Slack's binding ownership and sealed-token checks. */
export async function genericSlackTokenForIdentity(
  identity: Extract<SlackChannelIdentity, { kind: "generic" }>,
  dependencies: GenericSlackTokenDependencies
): Promise<string> {
  const tenant = await dependencies.tenantForBinding("slack", identity.teamId);
  if (tenant === null) throw new Error(`no active slack workspace binding for ${identity.teamId}`);
  if (tenant.tenantId !== identity.tenantId) {
    throw new Error(`slack workspace ${identity.teamId} no longer belongs to this tenant`);
  }
  const installed = await dependencies.channelSecret("slack", identity.teamId);
  if (installed === null) throw new Error(`no slack token is installed for ${identity.teamId}`);
  return installed;
}
