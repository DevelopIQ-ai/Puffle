/**
 * Trusted identity for a persistent session computer.
 *
 * A Daytona VM belongs to one verified Eve session. The owning organization
 * remains the authorization and billing principal, but it cannot by itself
 * select a machine. Live authentication is remembered only long enough to
 * construct the candidate below; durable ownership is checked again before
 * provider or billing work begins.
 */
import { createHash } from "node:crypto";
import { recordSessionOwner } from "@puffle/memory";
import { consoleChatOwnerOptions } from "./console-chat-visibility.ts";
import { sandboxNameForScope } from "./computer.ts";
import { memberId } from "./org.ts";

/**
 * The fields one sandbox open carries into scope resolution: the eve session
 * it belongs to and whatever durable metadata an earlier open captured. eve
 * no longer ships this shape, so the provider implementation synthesizes it
 * from the provider session context and tests build it directly.
 */
export interface ComputeBackendCreateInput {
  readonly sessionKey: string;
  readonly existingMetadata?: unknown;
  readonly tags?: { readonly sessionId?: string };
}

const MAX_TRACKED_SESSIONS = 4096;
export const SESSION_COMPUTER_IDENTITY_VERSION = 1;

const UNVERIFIED = "unverified:";

/** The scope of a turn that arrived with no session at all. */
export const UNSCOPED = `${UNVERIFIED}none`;

/** A temporary-backend identifier only. It never names a persistent computer. */
export function sessionScope(sessionId: string): string {
  return `${UNVERIFIED}session:${sessionId}`;
}

export function isOrgScope(scope: string): boolean {
  return !scope.startsWith(UNVERIFIED);
}

function isValidOrgSlug(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

function isValidSessionId(value: string): boolean {
  return value.length > 0 && value.length <= 200 && /^[\x21-\x7e]+$/.test(value);
}

/**
 * The provider-neutral identity. `machineKey` is intentionally opaque: it is
 * derived only from the versioned verified owner, exact Eve session, and
 * owner generation. It is never derived from a backend name or session key.
 */
export interface SessionComputerIdentity {
  readonly version: typeof SESSION_COMPUTER_IDENTITY_VERSION;
  readonly orgId: string;
  readonly sessionId: string;
  readonly ownerGeneration: number;
  readonly machineKey: string;
}

export function sessionComputerKey(
  orgId: string,
  sessionId: string,
  ownerGeneration: number
): string {
  if (!isValidOrgSlug(orgId)) throw new Error("invalid computer organization id");
  if (!isValidSessionId(sessionId)) throw new Error("invalid computer session id");
  if (!Number.isSafeInteger(ownerGeneration) || ownerGeneration < 1) {
    throw new Error("invalid computer owner generation");
  }
  const material = [SESSION_COMPUTER_IDENTITY_VERSION, orgId, sessionId, ownerGeneration].join("\u0000");
  const digest = createHash("sha256").update(material).digest("hex").slice(0, 32);
  return `session-v${SESSION_COMPUTER_IDENTITY_VERSION}-${digest}`;
}

export function sessionComputerIdentity(
  orgId: string,
  sessionId: string,
  ownerGeneration = 1
): SessionComputerIdentity {
  return {
    version: SESSION_COMPUTER_IDENTITY_VERSION,
    orgId,
    sessionId,
    ownerGeneration,
    machineKey: sessionComputerKey(orgId, sessionId, ownerGeneration)
  };
}

export function sameSessionComputerIdentity(
  left: SessionComputerIdentity,
  right: SessionComputerIdentity
): boolean {
  return left.version === right.version &&
    left.orgId === right.orgId &&
    left.sessionId === right.sessionId &&
    left.ownerGeneration === right.ownerGeneration &&
    left.machineKey === right.machineKey;
}

/** What the hook has observed for a live session in this process. */
type SessionScope =
  | { readonly kind: "verified"; readonly orgId: string }
  | { readonly kind: "unverified" };

const scopeBySession = new Map<string, SessionScope>();

function rememberSessionScope(sessionId: string, scope: SessionScope): void {
  scopeBySession.delete(sessionId);
  scopeBySession.set(sessionId, scope);
  while (scopeBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = scopeBySession.keys().next();
    if (oldest.done === true) break;
    scopeBySession.delete(oldest.value);
  }
}

export function rememberSandboxScope(sessionId: string, orgId: string): void {
  if (!isValidSessionId(sessionId) || !isValidOrgSlug(orgId)) return;
  rememberSessionScope(sessionId, { kind: "verified", orgId });
}

/** Stable, tenant-scoped computer owner used by every run of one automation. */
export function automationComputerSessionId(orgId: string, automationId: string, clerkUserId: string): string {
  if (!isValidOrgSlug(orgId)) throw new Error("invalid computer organization id");
  if (!isValidSessionId(automationId)) throw new Error("invalid agent id");
  if (!isValidSessionId(clerkUserId)) throw new Error("invalid agent computer owner");
  const value = `automation-computer:${orgId}:${automationId}:${clerkUserId}`;
  if (!isValidSessionId(value)) throw new Error("agent computer identity is too long");
  return value;
}

/**
 * A direct-definition occurrence owns a computer for the life of that one
 * run. Recovered checkpoints retain the same `runId`, while concurrent
 * occurrences necessarily receive distinct machines.
 */
export function directAutomationComputerSessionId(orgId: string, runId: string): string {
  if (!isValidOrgSlug(orgId)) throw new Error("invalid computer organization id");
  if (!isValidSessionId(runId)) throw new Error("invalid direct agent run id");
  const value = `automation-run-computer:${orgId}:${runId}`;
  if (!isValidSessionId(value)) throw new Error("direct agent computer identity is too long");
  return value;
}

export function rememberUnverifiedSandboxScope(sessionId: string): void {
  if (!isValidSessionId(sessionId)) return;
  rememberSessionScope(sessionId, { kind: "unverified" });
}

type VerifiedSandboxPrincipal = {
  readonly principalId?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
};

type SessionStartContext = {
  readonly session: {
    readonly id: string;
    readonly auth: {
      readonly current: VerifiedSandboxPrincipal | null;
      readonly initiator?: VerifiedSandboxPrincipal | null;
    };
  };
};

/**
 * Records the durable owner where the verified session identity is already
 * available to the sandbox lifecycle. A later sandbox lookup must see this
 * row before it can attach a retained computer.
 */
export async function rememberSandboxOwnerForTurn(
  sessionId: string,
  principal: VerifiedSandboxPrincipal | null | undefined,
  recordOwner: typeof recordSessionOwner = recordSessionOwner
): Promise<void> {
  if (principal === null || principal === undefined) {
    rememberUnverifiedSandboxScope(sessionId);
    return;
  }
  const orgId = principal.attributes?.orgId;
  if (typeof orgId !== "string" || orgId.length === 0) {
    rememberUnverifiedSandboxScope(sessionId);
    return;
  }
  rememberSandboxScope(sessionId, orgId);
  const clerkUserId = principal.attributes?.clerkUserId;
  const principalId = principal.principalId;
  await recordOwner(
    sessionId,
    orgId,
    typeof principalId === "string"
      ? memberId({
          principalId,
          ...(typeof clerkUserId === "string" ? { clerkUserId } : {})
        })
      : undefined,
    consoleChatOwnerOptions(principal)
  );
}

export async function recordSandboxOwnerAtSessionStart(
  ctx: SessionStartContext,
  rememberOwner: typeof rememberSandboxOwnerForTurn = rememberSandboxOwnerForTurn
): Promise<null> {
  await rememberOwner(ctx.session.id, ctx.session.auth.initiator ?? ctx.session.auth.current);
  return null;
}

/** Retained only for temporary-backend callers and legacy tests. */
export function resolveSandboxScope(sessionId: string | undefined): string {
  if (sessionId === undefined) return UNSCOPED;
  const observed = scopeBySession.get(sessionId);
  return observed?.kind === "verified" ? observed.orgId : sessionScope(sessionId);
}

/** Durable metadata written by the Daytona backend's captureState. */
export interface ScopeMetadata {
  readonly version: typeof SESSION_COMPUTER_IDENTITY_VERSION;
  readonly orgId: string;
  readonly sessionId: string;
  readonly ownerGeneration: number;
  readonly machineKey: string;
  readonly sandboxId: string;
  readonly name: string;
}

/** Where the candidate came from and how much trust it carries. */
export type ScopeSource = "live" | "recovered" | "fallback" | "conflict";

/** The result of resolving a candidate persistent-computer identity. */
export interface ScopeResolution {
  /** The opaque machine key, or an unverified temporary scope. */
  readonly scope: string;
  readonly source: ScopeSource;
  readonly identity?: SessionComputerIdentity;
  readonly metadata?: ScopeMetadata;
}

function fallbackResolution(
  input: ComputeBackendCreateInput,
  source: Extract<ScopeSource, "fallback" | "conflict"> = "fallback"
): ScopeResolution {
  if (typeof input.sessionKey === "string" && input.sessionKey.length > 0) {
    return { scope: sessionScope(input.sessionKey), source };
  }
  return { scope: UNSCOPED, source };
}

function metadataSessionId(input: ComputeBackendCreateInput): string | undefined {
  const sessionId = input.tags?.sessionId;
  return typeof sessionId === "string" && isValidSessionId(sessionId) ? sessionId : undefined;
}

function resolveVerifiedMetadata(metadata: unknown, addressedSessionId: string): ScopeMetadata | undefined {
  if (metadata === null || Array.isArray(metadata) || typeof metadata !== "object") return undefined;
  const record = metadata as Record<string, unknown>;
  const nested = record.metadata;
  if (record.version === undefined && nested !== null && !Array.isArray(nested) && typeof nested === "object") {
    return resolveVerifiedMetadata(nested, addressedSessionId);
  }
  if (record.version !== SESSION_COMPUTER_IDENTITY_VERSION) return undefined;
  if (typeof record.orgId !== "string" || !isValidOrgSlug(record.orgId)) return undefined;
  if (typeof record.sessionId !== "string" || record.sessionId !== addressedSessionId) return undefined;
  if (typeof record.ownerGeneration !== "number" ||
      !Number.isSafeInteger(record.ownerGeneration) || record.ownerGeneration < 1) return undefined;
  if (typeof record.machineKey !== "string" ||
      record.machineKey !== sessionComputerKey(record.orgId, record.sessionId, record.ownerGeneration)) {
    return undefined;
  }
  if (typeof record.sandboxId !== "string" || record.sandboxId.length === 0) return undefined;
  if (typeof record.name !== "string" || record.name !== sandboxNameForScope(record.machineKey)) return undefined;
  return {
    version: SESSION_COMPUTER_IDENTITY_VERSION,
    orgId: record.orgId,
    sessionId: record.sessionId,
    ownerGeneration: record.ownerGeneration,
    machineKey: record.machineKey,
    sandboxId: record.sandboxId,
    name: record.name
  };
}

export function isVercelFallbackMetadata(metadata: unknown): boolean {
  if (metadata === null || Array.isArray(metadata) || typeof metadata !== "object") return false;
  const sandboxName = (metadata as Record<string, unknown>).sandboxName;
  return typeof sandboxName === "string" && sandboxName.length > 0;
}

function identityFromMetadata(metadata: ScopeMetadata): SessionComputerIdentity {
  return sessionComputerIdentity(metadata.orgId, metadata.sessionId, metadata.ownerGeneration);
}

/**
 * Resolves a candidate from live route auth or versioned captured metadata.
 * The caller must still resolve the candidate against durable session ownership
 * before it can be used for policy, billing, or a Daytona request.
 */
export function resolveSandboxBackendScope(input: ComputeBackendCreateInput): ScopeResolution {
  const sessionId = metadataSessionId(input);
  if (sessionId === undefined) return fallbackResolution(input);
  const observed = scopeBySession.get(sessionId);
  const recovered = input.existingMetadata === undefined
    ? undefined
    : resolveVerifiedMetadata(input.existingMetadata, sessionId);

  if (observed?.kind === "unverified") return fallbackResolution(input);
  // Older sessions could open the fallback before event hooks recorded auth.
  // Preserve any already-opened fallback across later steps so
  // one session never changes machines after files have been written.
  if (recovered === undefined && isVercelFallbackMetadata(input.existingMetadata)) {
    return fallbackResolution(input);
  }
  const liveOrg = observed?.kind === "verified" ? observed.orgId : undefined;

  if (liveOrg !== undefined) {
    // Live verified auth chooses the organization. Captured metadata can only
    // help recover the provider id after it independently agrees with that
    // organization; an old workspace's metadata is never a reason to fall
    // back to an unrelated temporary machine.
    const matchingMetadata = recovered?.orgId === liveOrg ? recovered : undefined;
    const identity = matchingMetadata === undefined
      ? sessionComputerIdentity(liveOrg, sessionId)
      : identityFromMetadata(matchingMetadata);
    return {
      scope: identity.machineKey,
      source: "live",
      identity,
      ...(matchingMetadata === undefined ? {} : { metadata: matchingMetadata })
    };
  }

  if (recovered !== undefined) {
    const identity = identityFromMetadata(recovered);
    return { scope: identity.machineKey, source: "recovered", identity, metadata: recovered };
  }
  return fallbackResolution(input);
}

/** Test-only: clear the process-local session map to simulate a restart. */
export function clearSandboxScope(): void {
  scopeBySession.clear();
}
