import { consoleAuthSession } from "./auth-session";
import { consoleRequestAuth } from "./console-request-auth";
import { authProvider } from "../../../../agent/lib/auth-provider";
import { clerkHasVerifiedContact, ContactVerificationUnavailableError, type ContactVerificationDiagnostic } from "../../../../agent/lib/clerk-contact-verification";
import { after } from "next/server";
import { headers } from "next/headers";
import { incidentSessionId, observeProductionRequest, type IncidentErrorDetail } from "../../../../agent/lib/production-incident";
import { admitProductionIncident } from "../../../../agent/lib/production-incident-receipts";
import { consoleEventIdentity } from "../../../../agent/lib/posthog-events";
import { randomUUID } from "node:crypto";
import * as memory from "@puffle/memory";
import { BYOK_PROVIDERS, CODEX_MODEL_CHOICE, DEFAULT_PUFFLE_MODEL, PUFFLE_MODEL_CATALOG, PERSONAL_BYOK_MODELS, PERSONAL_CODEX_MODELS, PERSONAL_CLAUDE_MODELS, isPersonalClaudeModelChoice, REASONING_EFFORTS, byokModelProvider, defaultByokModelChoice, defaultPersonalCodexModelChoice, isByokModelChoice, type ByokProvider, type PersonalCodexModelChoice, type ReasoningEffort, MemoryStore, isApprovedPuffleModel, isPersonalCodexModelChoice, normalizePuffleModel, assertPreviewOrganization, findTenant, listBindings, provisionTenant, provisioningConfigured, TenantCapacityError, requireControlPlaneConfigured, withDatabaseDiagnostics, withTenantDatabase, type PuffleModelCatalogEntry, type Tenant } from "@puffle/memory";
import { channelActivity, getTrustedConsoleChatLineage as trustedChatLineage, type ChannelActivity, type ConsoleChatLineage as ChatLineage } from "../../../../agent/lib/console-store";
import { databaseDiagnosticsSink } from "../../../../agent/lib/database-diagnostics";
import { slackApi } from "../../../../agent/lib/slack-api";
import { orgIdForClerk } from "../../../../agent/lib/org-id";
import { slackOAuthConfigured } from "./slack-oauth";
import { connectorRunnerConfigured } from "../../../../agent/lib/executor-runner-config";
import { OrgDirectoryError, clerkNotFound } from "./clerk-errors";
import { canManageOrgConfig, canManageOrgMembers } from "./console-permissions";
import { type SlackWorkspace } from "../console-api";

/**
 * Server-side console state. The web app and the eve runtime are two processes
 * over one database, so the API this app serves reuses the agent's own org and
 * chat-index modules rather than keeping a second copy of either.
 */

/**
 * The workspace of the signed-in caller's active organization, or null when
 * there is no Clerk session or that session is in no organization. A workspace
 * is always an organization, because an organization is what is billed.
 */
export async function currentOrg(): Promise<string | null> {
  const caller = await currentCaller();
  return caller === null ? null : caller.orgId;
}

export interface ConsoleCaller {
  userId: string;
  /** The workspace of the organization selected in verified Clerk auth. */
  orgId: string;
  /** The raw Clerk organization id, used only with Clerk's own APIs. */
  clerkOrgId: string;
  orgRole: string | undefined;
  orgPermissions: string[] | undefined;
  has: (params: { role?: string; permission?: string }) => boolean;
}

export interface ConsoleIncidentDiagnostics {
  /** Attach only a validated chat that the verified caller may access. */
  chat(sessionId: string, permission: ChatPermission): void;
  /** Record classified detail for an error the route handles into a failed response. */
  error(detail: IncidentErrorDetail): void;
}

/** A signed-in person, who may be in no organization yet. */
export interface ConsolePerson {
  userId: string;
  clerkOrgId: string | undefined;
}

/**
 * The verified caller, or null when the request carries no Clerk session or
 * that session has no active organization. There is no private workspace to
 * fall back to: a person outside an organization has nothing to read here, and
 * `withConsoleOrg` tells the two cases apart so one is a 401 and the other 403.
 */
type ConsoleTimingSink = (stage: "session" | "mapping" | "tenant", milliseconds: number) => void;

export async function currentCaller(onTiming?: ConsoleTimingSink, onRejection?: (rejection: ConsoleAuthRejection) => void): Promise<ConsoleCaller | null> {
  let started = performance.now();
  const { orgId: clerkOrgId, userId, orgRole, orgPermissions, has, sessionClaims } = await consoleAuthSession();
  onTiming?.("session", performance.now() - started);
  if (userId === null) {
    onRejection?.({ reason: "missing_session" });
    return null;
  }
  let contactCheck: ContactVerificationDiagnostic | undefined;
  let verified = true;
  if (authProvider() === "clerk") try {
    verified = await clerkHasVerifiedContact(userId, sessionClaims, undefined, result => { contactCheck = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) onRejection?.({ reason: "contact_unverified", contactCheck });
    throw cause;
  }
  if (!verified) {
    onRejection?.({ reason: "contact_unverified", contactCheck });
    return null;
  }
  if (!clerkOrgId) {
    onRejection?.({ reason: "no_organization" });
    return null;
  }
  started = performance.now();
  const orgId = await orgIdForClerk(clerkOrgId);
  onTiming?.("mapping", performance.now() - started);
  return {
    userId,
    orgId,
    clerkOrgId,
    orgRole: orgRole ?? undefined,
    orgPermissions: orgPermissions ?? undefined,
    has: has as ConsoleCaller["has"]
  };
}

/** The signed-in person, whether or not they are in an organization yet. */
export async function currentPerson(onRejection?: (rejection: ConsoleAuthRejection) => void): Promise<ConsolePerson | null> {
  const { orgId: clerkOrgId, userId, sessionClaims } = await consoleAuthSession();
  if (userId === null) {
    onRejection?.({ reason: "missing_session" });
    return null;
  }
  let contactCheck: ContactVerificationDiagnostic | undefined;
  let verified = true;
  if (authProvider() === "clerk") try {
    verified = await clerkHasVerifiedContact(userId, sessionClaims, undefined, result => { contactCheck = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) onRejection?.({ reason: "contact_unverified", contactCheck });
    throw cause;
  }
  if (!verified) {
    onRejection?.({ reason: "contact_unverified", contactCheck });
    return null;
  }
  return { userId, clerkOrgId: clerkOrgId ?? undefined };
}

type ConsoleAuthRejection = {
  readonly reason: "missing_session" | "contact_unverified" | "no_organization";
  readonly contactCheck?: ContactVerificationDiagnostic;
};

/**
 * Runs `work` for the signed-in org with every read and write pointed at that
 * org's own database, provisioning its durable state on first sight. This is
 * the console's half of the runtime's `withOrgScope`: the console is a second
 * process over the same postgres, so without this step it would open the
 * deployment's own database and read state belonging to nobody in particular.
 *
 * The control plane is required. An org with no tenant yet is a customer who
 * just signed up, so their database is created here rather than by hand: the
 * console is the first thing a new customer touches. A tenant that exists but
 * is not active is refused, since suspension has to mean something on every
 * path.
 *
 * The second argument to `work` is the verified ConsoleCaller, so read routes
 * can decide what metadata to expose without doing a second auth round-trip.
 */
export async function withConsoleOrg(
  work: (orgId: string, caller: ConsoleCaller, diagnostics: ConsoleIncidentDiagnostics) => Promise<Response>,
  route = "/api",
  onTiming?: ConsoleTimingSink
): Promise<Response> {
  requireControlPlaneConfigured();
  let rejection: ConsoleAuthRejection | undefined;
  let caller: ConsoleCaller | null;
  try {
    caller = await currentCaller(onTiming, result => { rejection = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) return contactVerificationFailure(cause, rejection?.contactCheck);
    throw cause;
  }
  if (caller === null) return noWorkspace(rejection);
  const previewRefusal = refuseWrongPreviewOrganization(caller);
  if (previewRefusal !== null) return previewRefusal;
  const started = performance.now();
  return withProvisionedOrg(caller, (orgId, diagnostics) => {
    onTiming?.("tenant", performance.now() - started);
    return work(orgId, caller, diagnostics);
  }, route);
}

/** Same tenant and Preview admission, with Clerk verification inside the API. */
export async function withConsoleOrgRequest(
  request: Request,
  work: (orgId: string, caller: ConsoleCaller, diagnostics: ConsoleIncidentDiagnostics) => Promise<Response>,
  route: string,
  onTiming?: (stage: "session" | "mapping" | "tenant", milliseconds: number) => void
): Promise<Response> {
  requireControlPlaneConfigured();
  let started = performance.now();
  let contactCheck: ContactVerificationDiagnostic | undefined;
  let verified: Awaited<ReturnType<typeof consoleRequestAuth>>;
  try {
    verified = await consoleRequestAuth(request, result => { contactCheck = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) return contactVerificationFailure(cause, contactCheck);
    throw cause;
  }
  onTiming?.("session", performance.now() - started);
  if (!verified?.userId) return noWorkspace(contactCheck
    ? { reason: "contact_unverified", contactCheck } : { reason: "missing_session" });
  if (!verified.orgId) return Response.json({ ok: false, error: "no_organization" }, { status: 403 });
  started = performance.now();
  const caller: ConsoleCaller = {
    userId: verified.userId,
    orgId: await orgIdForClerk(verified.orgId),
    clerkOrgId: verified.orgId,
    orgRole: verified.orgRole,
    orgPermissions: verified.orgPermissions,
    has: verified.has as ConsoleCaller["has"]
  };
  onTiming?.("mapping", performance.now() - started);
  const previewRefusal = refuseWrongPreviewOrganization(caller);
  if (previewRefusal !== null) return previewRefusal;
  started = performance.now();
  return withProvisionedOrg(caller, (orgId, diagnostics) => {
    onTiming?.("tenant", performance.now() - started);
    sweepPreviewBrowsersAfter(orgId);
    return work(orgId, caller, diagnostics);
  }, route);
}

function sweepPreviewBrowsersAfter(orgId: string): void {
  if (process.env.VERCEL_ENV !== "preview") return;
  try {
    after(async () => {
      const sweep = await import("../../../../agent/lib/preview-browser-sweep");
      if (sweep.previewCloudBrowserSweepDue(orgId)) await sweep.sweepPreviewCloudBrowsers(orgId);
    });
  } catch {   }
}

/**
 * Runs `work` for a signed-in person who may be in no organization yet, with no
 * workspace opened. Only creating an organization uses this: it is the one
 * thing somebody does before they have a workspace to do it in.
 */
export async function withConsolePerson(
  work: (person: ConsolePerson) => Promise<Response>
): Promise<Response> {
  let rejection: ConsoleAuthRejection | undefined;
  let person: ConsolePerson | null;
  try {
    person = await currentPerson(result => { rejection = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) return contactVerificationFailure(cause, rejection?.contactCheck);
    throw cause;
  }
  if (person === null) return noWorkspace(rejection);
  return answeredWithStaleClerkReference(() => work(person));
}

/**
 * Clerk can answer 404 for an id verified auth still names: the organization
 * was deleted after the session was issued, or the member or invitation is
 * already gone. A stale reference like that is a client answer, not a
 * deployment failure, so the request replies 404 instead of becoming an
 * incident. Every org-scoped and person-scoped route answers through here so
 * the mapping does not have to be repeated at each Clerk call site.
 */
async function answeredWithStaleClerkReference(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (cause) {
    if (cause instanceof OrgDirectoryError && cause.status >= 400 && cause.status < 500) {
      return Response.json({ ok: false, error: cause.message }, { status: cause.status });
    }
    if (clerkNotFound(cause)) {
      return Response.json({ ok: false, error: "organization_not_found" }, { status: 404 });
    }
    throw cause;
  }
}

/**
 * A contact lookup outage is a 503, not proof of sign-out. Signed in but in no organization is
 * a 403, because authenticating again changes nothing: the answer is to be put
 * in an organization, which is what a workspace and its bill belong to.
 */
function noWorkspace(rejection: ConsoleAuthRejection | undefined): Response {
  if (rejection?.reason !== "no_organization") {
    const check = rejection?.contactCheck;
    const unavailable = check?.outcome === "lookup_failed"
      && (check.status === null || check.status === 429 || check.status >= 500);
    const response = unavailable
      ? Response.json({ ok: false, error: "authentication_unavailable" }, { status: 503,
        headers: { "cache-control": "private, no-store" } })
      : unauthorized();
    if (process.env.VERCEL_ENV === "preview" && process.env.PUFFLE_PREVIEW_ENVIRONMENT_ID && rejection) {
      const traceId = randomUUID();
      const reason = rejection.contactCheck?.outcome === "lookup_failed"
        ? "contact_lookup_failed" : rejection.reason;
      response.headers.set("cache-control", "private, no-store");
      response.headers.set("x-puffle-auth-trace", traceId);
      response.headers.set("x-puffle-preview-auth-reason", reason);
      if (rejection.contactCheck?.status !== null && rejection.contactCheck?.status !== undefined) {
        response.headers.set("x-puffle-preview-auth-status", String(rejection.contactCheck.status));
      }
      console.warn(JSON.stringify({ event: "preview_console_auth_rejected", traceId, reason,
        ...(rejection.contactCheck ? { contactCheck: rejection.contactCheck } : {}) }));
    }
    return response;
  }
  return Response.json({ ok: false, error: "no_organization" }, { status: 403 });
}

function contactVerificationFailure(cause: ContactVerificationUnavailableError, check?: ContactVerificationDiagnostic): Response {
  const response = cause.response;
  if (process.env.VERCEL_ENV !== "preview" || !process.env.PUFFLE_PREVIEW_ENVIRONMENT_ID || check === undefined) return response;
  const traceId = randomUUID();
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-puffle-auth-trace", traceId);
  response.headers.set("x-puffle-preview-auth-reason", "contact_lookup_failed");
  if (check.status !== null) response.headers.set("x-puffle-preview-auth-status", String(check.status));
  console.warn(JSON.stringify({ event: "preview_console_auth_rejected", traceId, reason: "contact_lookup_failed", contactCheck: check }));
  return response;
}

export { canManageOrgConfig, canManageOrgMembers, type OrgMembershipClaims } from "./console-permissions";

export type ChatPermission = "unclaimed" | "owner" | "reader" | "admin" | "none";

/** Authorization for one addressed Eve session, based only on verified identity. */
export async function chatPermission(
  orgId: string,
  caller: ConsoleCaller,
  sessionId: string
): Promise<ChatPermission> {
  const owner = await memory.sessionOwnerIdentity(sessionId);
  if (owner === null) return "unclaimed";
  if (owner.tenantId !== orgId) return "none";
  // A chat written before members were recorded belongs to the organization
  // rather than to a person, so an admin may act on it and a member may read it.
  if (owner.principalId === null) return canManageOrgMembers(caller) ? "admin" : "reader";
  if (owner.principalId === caller.userId || owner.principalId === `clerk:${caller.userId}`) return "owner";
  // A member's chat is private to them, admins included, until they share
  // it. One that read their private content, such as private Slack, never is.
  if (!memory.sessionSharedWith(owner, caller.userId)) {
    // An agent's conversation is readable by whoever the agent is shared with.
    if (owner.ownerOnly !== true && await memory.automationRunSessionVisibleTo(orgId, sessionId,
      { principalId: caller.userId, clerkOrganizationId: caller.clerkOrgId })) return "reader";
    return "none";
  }
  return canManageOrgMembers(caller) ? "admin" : "reader";
}

/** Who the caller's chat is shared with, or null when it is not theirs. */
export async function ownChatSharing(
  orgId: string,
  caller: ConsoleCaller,
  sessionId: string
): Promise<{ members: string[]; orgWide: boolean; public: boolean; privateContent: boolean } | null> {
  const owner = await memory.sessionOwnerIdentity(sessionId);
  if (owner === null || owner.tenantId !== orgId) return null;
  if (owner.principalId !== caller.userId && owner.principalId !== `clerk:${caller.userId}`) return null;
  return {
    members: [...owner.sharing?.members ?? []],
    orgWide: owner.sharing?.orgWide === true,
    public: memory.sessionPublished(owner),
    privateContent: owner.ownerOnly === true
  };
}

/**
 * Replaces who the caller's own chat is shared with, across every session in
 * its lineage, so a retired session is never readable by someone it was
 * unshared from. False when nothing changed.
 */
export async function shareOwnChat(
  orgId: string,
  caller: ConsoleCaller,
  sessionId: string,
  sharing: { members: readonly string[]; orgWide: boolean; public?: boolean }
): Promise<boolean> {
  const chat = await trustedChatLineage(orgId, sessionId);
  return memory.setSessionSharing(sessionId, orgId, caller.userId, sharing, chat?.priorSessionIds ?? []);
}

/** A continuation inherits a source chat kept private to its owner. */
export async function carryChatOwnerOnly(orgId: string, from: string, to: string): Promise<void> {
  await memory.carrySessionOwnerOnly(from, to, orgId);
}

/**
 * The chat's history lineage, or null when any session in it is private to
 * someone other than the caller. Resolving the lineage can link an agent's
 * earlier sessions, and with them their privacy, after the caller's
 * permission was checked, so the whole lineage is checked again here with a
 * fresh read before any of its history is returned.
 */
export async function getReadableChatLineage(
  orgId: string,
  caller: ConsoleCaller,
  sessionId: string
): Promise<ChatLineage | null> {
  const chat = await trustedChatLineage(orgId, sessionId);
  if (chat === null) return null;
  const owners = await memory.sessionOwnerIdentities([...chat.priorSessionIds, chat.sessionId]);
  const isCaller = (principalId: string | null) =>
    principalId === caller.userId || principalId === `clerk:${caller.userId}`;
  return owners.some((owner) => owner.ownerOnly && !isCaller(owner.principalId)) ? null : chat;
}

/**
 * Drops other members' chats their owner has not shared with the caller, so
 * the workspace-wide list never names or previews them. The caller's own stay.
 */
export async function withoutOthersPrivateChats<T extends { id: string; ownerId: string | null }>(
  chats: readonly T[],
  caller: ConsoleCaller
): Promise<T[]> {
  const others = chats.filter((chat) => chat.ownerId !== caller.userId && chat.ownerId !== `clerk:${caller.userId}`)
    .map((chat) => chat.id);
  if (others.length === 0) return [...chats];
  const hidden = new Set((await memory.sessionOwnerIdentities(others))
    .filter((owner) => !memory.sessionSharedWith(owner, caller.userId)).map((owner) => owner.sessionId));
  return chats.filter((chat) => !hidden.has(chat.id));
}

/**
 * Like `withConsoleOrg`, but for routes that change the organization's own
 * configuration, which its administrators may write.
 */
export async function withConsoleOrgManager(
  work: (orgId: string, caller: ConsoleCaller) => Promise<Response>,
  route = "/api"
): Promise<Response> {
  requireControlPlaneConfigured();
  let rejection: ConsoleAuthRejection | undefined;
  let caller: ConsoleCaller | null;
  try {
    caller = await currentCaller(undefined, result => { rejection = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) return contactVerificationFailure(cause, rejection?.contactCheck);
    throw cause;
  }
  if (caller === null) return noWorkspace(rejection);
  const previewRefusal = refuseWrongPreviewOrganization(caller);
  if (previewRefusal !== null) return previewRefusal;
  if (!canManageOrgConfig(caller)) {
    return Response.json({ ok: false, error: "insufficient_permissions" }, { status: 403 });
  }
  return withProvisionedOrg(caller, (orgId) => work(orgId, caller), route);
}

/**
 * Like `withConsoleOrg`, but refuses anyone who is not an admin of their clerk
 * organization. Only the membership routes use this: inviting and removing
 * people changes the organization everybody is in, so it is not a thing an
 * ordinary member does.
 */
export async function withConsoleOrgAdmin(
  work: (orgId: string, caller: ConsoleCaller) => Promise<Response>,
  route = "/api",
  options: { erasingWorkspace?: true } = {}
): Promise<Response> {
  requireControlPlaneConfigured();
  let rejection: ConsoleAuthRejection | undefined;
  let caller: ConsoleCaller | null;
  try {
    caller = await currentCaller(undefined, result => { rejection = result; });
  } catch (cause) {
    if (cause instanceof ContactVerificationUnavailableError) return contactVerificationFailure(cause, rejection?.contactCheck);
    throw cause;
  }
  if (caller === null) return noWorkspace(rejection);
  const previewRefusal = refuseWrongPreviewOrganization(caller);
  if (previewRefusal !== null) return previewRefusal;
  if (!canManageOrgMembers(caller)) {
    return Response.json({ ok: false, error: "insufficient_permissions" }, { status: 403 });
  }
  // Deletion must be retryable after suspension or tenant removal. Never
  // provision or migrate a workspace on this path; all other routes stay gated.
  if (options.erasingWorkspace) {
    const tenant = await findTenant(caller.orgId);
    return tenant === null
      ? work(caller.orgId, caller)
      : withTenantDatabase(tenant.postgresUrl, () => work(caller.orgId, caller));
  }
  return withProvisionedOrg(caller, (orgId) => work(orgId, caller), route);
}

async function withProvisionedOrg(
  caller: ConsoleCaller,
  work: (orgId: string, diagnostics: ConsoleIncidentDiagnostics) => Promise<Response>,
  route: string
): Promise<Response> {
  // Retain verified identity before route code runs; never inspect the request URL.
  const { orgId, userId, clerkOrgId } = caller;
  let diagnosticSessionId: string | undefined;
  let diagnosticError: IncidentErrorDetail | undefined;
  const diagnostics: ConsoleIncidentDiagnostics = {
    chat(sessionId, permission) {
      if (permission !== "none" && permission !== "unclaimed") {
        diagnosticSessionId = incidentSessionId(sessionId);
      }
    },
    error(detail) {
      diagnosticError = detail;
    }
  };
  // Vercel's own request id lets the log drain recognize this request's lines
  // as already reported when the incident marker arrives in a later delivery.
  // headers() throws outside a request scope, e.g. in test harnesses.
  let platformRequestId: string | undefined;
  try { platformRequestId = (await headers()).get("x-vercel-id") ?? undefined; }
  catch { /* Callers outside a request scope have no platform request id. */ }
  // The read scope memoizes the control-plane point reads one request makes
  // against a remote database; it dies with the request.
  return memory.withReadScope(() => observeProductionRequest(
    orgId,
    () => withProvisionedTenant(orgId, (tenantId) => answeredWithStaleClerkReference(() => work(tenantId, diagnostics))),
    () => consoleEventIdentity({ orgId, userId, clerkOrgId, sessionId: "console-request" }),
    { route, ownerUserId: userId, defer: after, sessionId: () => diagnosticSessionId, errorDetail: () => diagnosticError,
      platformRequestId: () => platformRequestId, admit: async (...args) => {
      if (args[0] !== orgId) throw new Error("incident tenant unavailable");
      const tenant = await findTenant(orgId);
      if (!tenant || tenant.status !== "active") throw new Error("incident tenant unavailable");
      return withTenantDatabase(tenant.postgresUrl, () => admitProductionIncident(...args));
    } }
  ));
}

async function withProvisionedTenant(
  tenantId: string,
  work: (tenantId: string) => Promise<Response>
): Promise<Response> {
  const existing = await findTenant(tenantId);
  if (existing !== null && existing.status !== "active") {
    return refused(tenantId, "tenant_suspended");
  }
  if (existing === null && !provisioningConfigured()) {
    return refused(tenantId, "tenant_not_provisioned");
  }
  let tenant: Tenant;
  try {
    // Do not publish a native workspace on a deployment that cannot run it.
    if (existing === null && !connectorRunnerConfigured()) {
      throw new Error("executor_v2_runner_not_configured");
    }
    tenant = existing ?? (await provisionTenant(tenantId));
    await withDatabaseDiagnostics(
      tenantDiagnosticsContext(tenant),
      databaseDiagnosticsSink,
      () => withTenantDatabase(tenant.postgresUrl, () => new MemoryStore(tenantId).provision())
    );
  } catch (cause) {
    return provisioningFailed(tenantId, cause);
  }
  return withDatabaseDiagnostics(
    tenantDiagnosticsContext(tenant),
    databaseDiagnosticsSink,
    () => withTenantDatabase(tenant.postgresUrl, () => work(tenantId))
  );
}

/** Diagnostics binding for a verified tenant row; the URL is never emitted. */
function tenantDiagnosticsContext(tenant: Tenant) {
  return {
    store: "tenant" as const,
    connectionString: tenant.postgresUrl,
    orgId: tenant.tenantId,
    deploymentId: process.env.VERCEL_DEPLOYMENT_ID
  };
}

export {
  answerRatings,
  archiveChat,
  continueChat,
  continuedChatId,
  deleteChat,
  getConsoleChatSummary,
  getConsoleChatDraftResolutions,
  getConsoleChatLineage,
  getTrustedConsoleChatLineage,
  indexChatSearchText,
  listChats,
  rateAnswer,
  recordChatSenders,
  registerConsoleChatDraft,
  rejectConsoleChatDraft,
  renameChat,
  requestChatStop,
  saveChat,
  settleChatRunStatus,
  storedSlackChatSenders,
  type AnswerRating,
  type ConsoleChatLineage,
  type ConsoleChatDraftResolution,
  type ConsoleChatSummary
} from "../../../../agent/lib/console-store";
export {
  SavedModelChoiceUnavailableError,
  memberByokProviders,
  memberModelChoice,
  memberModelSelection,
  memberModelSelectionForUpdate,
  setMemberClaudeAccountChoice,
  setMemberCodexConnectionChoice,
  setMemberModelChoice,
  setMemberReasoningEffort
} from "../../../../agent/lib/model-choice";
export { codexIsLinked, codexLinkState, userCodexIsLinked, userCodexAccountIsLinked } from "../../../../agent/lib/codex-link";
export const pauseConsoleChatGoalsForMember = memory.pauseConsoleChatGoalsForMember;

/** One number the channel can show about itself, in the channel's own terms. */
export interface ChannelStat {
  label: string;
  value: number;
}

/** One channel the agent can be reached on, with what it takes to enable it. */
export interface ChannelStatus {
  id: string;
  name: string;
  /** True when the credentials this channel needs are present in the runtime env. */
  configured: boolean;
  /** What the channel is, said the same way whether or not it is configured. */
  detail: string;
  /**
   * The environment variables this channel is waiting on, named one per entry
   * so the console can set them as their own copyable things rather than as a
   * sentence a reader has to take apart.
   */
  requires: string[];
  /**
   * True when this org has the channel whether or not it works yet, so a setup
   * that is bound but unusable is still something this workspace has rather
   * than something it has never touched.
   */
  bound?: boolean;
  /** What this org has actually done on the channel. */
  stats: ChannelStat[];
  workspaces?: SlackWorkspace[];
  /** Where the org goes to connect this channel itself, when it can. */
  connect?: { label: string; href: string };
}

/**
 * The channels this deployment actually has, read from the same env the
 * channels themselves read and the same tables they write. A channel whose
 * credentials are missing is inert rather than absent, so it is listed as not
 * configured with the variables it wants, and never as a working transport.
 */
export async function channelStatuses(orgId: string, canInstallSlack = false): Promise<ChannelStatus[]> {
  const [activity, slack] = await Promise.all([
    channelActivity(orgId),
    slackStatus(orgId, canInstallSlack)
  ]);
  return [
    {
      ...slack,
      // Slack's rows are verified from the tenant credential above. A runtime
      // credential row alone cannot turn an invalid token back into connected.
      configured: slack.configured,
      id: "slack",
      name: "Slack",
      stats: traffic(activity, "slack")
    }
  ];
}

/**
 * Slack, as this organization sees it. A slack install is the organization's,
 * not the installer's: one workspace, one token, everybody in the organization
 * reaches puffle through it. So the answer is read at the shared organization
 * scope like email is, so every member sees the same connection and activity.
 * On a multi-tenant deployment the deployment's own env says nothing about
 * whether this customer has slack: the answer is whether a workspace is bound
 * to the organization and puffle holds its token. Only an administrator is
 * offered the install link, since the install is on everybody's behalf.
 */
async function slackStatus(
  organizationId: string,
  canInstall: boolean
): Promise<{
  configured: boolean;
  detail: string;
  requires: string[];
  bound: boolean;
  workspaces: SlackWorkspace[];
  connect?: { label: string; href: string };
}> {
  requireControlPlaneConfigured();
  const previewSlackUnavailable = process.env.VERCEL_ENV === "preview"
    && (process.env.PUFFLE_PREVIEW_NATIVE_SLACK_ENABLED !== "1" || !slackOAuthConfigured());
  if (previewSlackUnavailable) {
    return {
      configured: false,
      detail: "Slack is unavailable in this Preview deployment until the dedicated test app is configured.",
      requires: [],
      bound: false,
      workspaces: []
    };
  }
  const connect = canInstall && slackOAuthConfigured()
    ? { label: "Add to Slack", href: "/api/slack/install" }
    : undefined;
  const workspaces = (await listBindings(organizationId)).filter((binding) => binding.channel === "slack");
  const workspaceStatus = await Promise.all(workspaces.map(async (binding) => {
    let token: string | null = null;
    try {
      token = await memory.channelSecret("slack", binding.externalId);
    } catch {
      // A damaged credential must stay visible so a member can disconnect it.
    }
    if (token === null) {
      return {
        id: binding.externalId,
        name: binding.displayName ?? "Slack workspace",
        connected: false,
        canDisconnect: true
      };
    }
    if (binding.displayName) {
      return { id: binding.externalId, name: binding.displayName, connected: true, canDisconnect: true };
    }
    // Legacy bindings predate stored workspace names. Bound this one-time
    // lookup so Slack cannot hold up the Plugins pane for its normal timeout.
    const identity = await slackApi<{ ok?: boolean; team?: string; team_id?: string }>(
      token,
      "auth.test",
      undefined,
      1_500
    ).catch(() => null);
    const connected = identity?.ok === true
      && identity.team_id?.toLowerCase() === binding.externalId.toLowerCase();
    const name = connected && identity.team ? identity.team : "Slack workspace";
    if (connected && identity?.team) {
      await memory.setChannelBindingDisplayName("slack", binding.externalId, organizationId, identity.team)
        .catch(() => undefined);
    }
    return { id: binding.externalId, name, connected, canDisconnect: true };
  }));
  const installed = workspaceStatus.filter((workspace) => workspace.connected);
  if (installed.length > 0) {
    return {
      configured: true,
      detail: `Installed in ${installed.map((workspace) => workspace.name).join(", ")}, for everyone in this workspace.`,
      requires: [],
      bound: true,
      workspaces: workspaceStatus,
      connect
    };
  }
  if (workspaces.length > 0) {
    return {
      configured: false,
      detail: workspaces.length === 1
        ? "A Slack workspace is connected but needs attention."
        : `${workspaces.length} Slack workspaces are connected but need attention.`,
      requires: [],
      bound: true,
      workspaces: workspaceStatus,
      connect
    };
  }
  return {
    configured: false,
    detail: canInstall
      ? "Not connected. Add Puffle to your Slack workspace, once, for everyone here."
      : "Not connected. A workspace admin adds Puffle to Slack once, for everyone here.",
    requires: canInstall && !slackOAuthConfigured()
      ? ["SLACK_CLIENT_ID", "SLACK_CLIENT_SECRET", "PUFFLE_CONFIG_KEY"].filter((name) => !process.env[name])
      : [],
    bound: false,
    workspaces: [],
    connect
  };
}

function traffic(activity: ChannelActivity, channel: string): ChannelStat[] {
  return [
    { label: "delivered", value: activity.outbound[channel] ?? 0 }
  ];
}

export interface ConsoleModelOption {
  /** What the picker saves, which is the id the router serves. */
  id: string;
  label: string;
  /** The lab that made it, so the picker can show its mark where one belongs. */
  provider: string;
  providerLabel: string;
  /** The lane the picker offers the model as; absent for a linked account. */
  tier?: "high" | "medium" | "low";
  /** Whether this member is charged for it. */
  free: boolean;
  /**
   * How much the model can read at once, as the catalog states it. Null for a
   * linked account, whose window is whatever that subscription serves rather
   * than something this deployment knows.
   */
  contextWindow: number | null;
  /**
   * The id of this model's fast variant, or null where the lab serves none.
   * Fast is the same model answering sooner for less thinking, so the picker
   * offers it as a toggle on this row rather than as another model in the list.
   */
  fastId: string | null;
  /** MIME types Puffle will accept for this model. */
  attachmentMediaTypes: string[];
  /**
   * Only the personal rows carry this: whether this member's account or key
   * is connected. False turns the picker's row into a connect prompt.
   */
  linked?: boolean;
  /** Which member-owned provider key serves the model; unset for managed rows. */
  byokProvider?: ByokProvider;
}

export interface ConsoleModelInfo {
  executor: string;
  /** The saved choice, or null only when a retired model must be replaced. */
  model: string | null;
  /** The member's saved effort for their personal Codex model, or "default". */
  reasoningEffort: string;
  /** The efforts a personal Codex model can be asked for. */
  reasoningEfforts: ReasoningEffort[];
  serviceTier: string;
  /** The models this deployment will serve, in the order the picker offers them. */
  options: ConsoleModelOption[];
  /** The saved choice was retired, so no turn may start until it is replaced. */
  selectionErrorCode?: "selected_model_unavailable";
}

function personalCodexOption(entry: (typeof PERSONAL_CODEX_MODELS)[number]): ConsoleModelOption {
  return {
    id: entry.id,
    label: entry.label,
    provider: "codex",
    providerLabel: "Personal Codex",
    free: true,
    contextWindow: null,
    fastId: null,
    attachmentMediaTypes: [...memory.attachmentCapabilitiesForModel(entry.id).mediaTypes],
    linked: true
  };
}

/**
 * The picker always offers a Personal row; with no Codex account linked the
 * row has nothing to save, so it stands in as the connect prompt instead.
 */
const UNLINKED_PERSONAL_OPTION: ConsoleModelOption = {
  id: CODEX_MODEL_CHOICE,
  label: "Personal Codex",
  provider: "codex",
  providerLabel: "Personal Codex",
  free: true,
  contextWindow: null,
  fastId: null,
  attachmentMediaTypes: [],
  linked: false
};

const BYOK_PROVIDER_LABELS: Record<ByokProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter"
};

function byokOption(entry: (typeof PERSONAL_BYOK_MODELS)[number], linked: boolean): ConsoleModelOption {
  return {
    id: entry.id,
    label: entry.label,
    provider: entry.provider,
    providerLabel: BYOK_PROVIDER_LABELS[entry.provider],
    free: true,
    contextWindow: entry.contextWindow,
    fastId: null,
    attachmentMediaTypes: [...memory.attachmentCapabilitiesForModel(entry.id).mediaTypes],
    linked,
    byokProvider: entry.provider
  };
}

/**
 * Every provider gets a row whether or not a key is stored, matching how the
 * unlinked Codex row stands in as the connect prompt.
 */
function byokOptions(byokProviders: readonly ByokProvider[]): ConsoleModelOption[] {
  return BYOK_PROVIDERS.flatMap((provider) => {
    const linked = byokProviders.includes(provider);
    if (!linked) {
      return [{
        id: `byok:${provider}`,
        label: BYOK_PROVIDER_LABELS[provider],
        provider,
        providerLabel: BYOK_PROVIDER_LABELS[provider],
        free: true,
        contextWindow: null,
        fastId: null,
        attachmentMediaTypes: [],
        linked: false,
        byokProvider: provider
      } satisfies ConsoleModelOption];
    }
    return PERSONAL_BYOK_MODELS
      .filter((entry) => entry.provider === provider && entry.id !== `byok:${provider}`)
      .map((entry) => byokOption(entry, true));
  });
}

/**
 * Resolves the active model configuration for a workspace, including what
 * turn will actually run on: their own saved choice, or the deployment default
 * until they make one. The catalog is the runtime's own approved list rather
 * than a second copy of it, so a model the router would refuse is never offered.
 */
export function modelInfo(
  chosen: string | null,
  codexLinked = false,
  selectionErrorCode: "selected_model_unavailable" | null = null,
  reasoningEffort: ReasoningEffort | null = null,
  byokProviders: readonly ByokProvider[] = [],
  /** Whether the member's verified staff email grants internal access. */
  internalAccess = false,
  claudeLinked = false
): ConsoleModelInfo {
  const served = ([...PUFFLE_MODEL_CATALOG] as PuffleModelCatalogEntry[])
    .filter((entry) => entry.tier !== undefined || (internalAccess && entry.internal === true))
    .filter((entry) => fastVariantOf(entry.id) === null)
    .sort((left, right) => {
      const byLane = laneRank(left.tier ?? "low") - laneRank(right.tier ?? "low");
      return byLane !== 0 ? byLane : left.label.localeCompare(right.label);
    })
    .map((entry) => ({
      id: entry.id,
      label: entry.label,
      provider: entry.provider,
      providerLabel: entry.providerLabel,
      tier: entry.tier,
      free: false,
      contextWindow: entry.contextWindow,
      internal: entry.internal === true ? true : undefined,
      fastId: fastVariant(entry.id),
      attachmentMediaTypes: [...memory.attachmentCapabilitiesForModel(entry.id).mediaTypes]
    }));

  const personalChoice = isPersonalCodexModelChoice(chosen) && chosen !== CODEX_MODEL_CHOICE
    ? chosen
    : defaultPersonalCodexModelChoice();
  // The saved `byok:<provider>` alias means the account's recommended model,
  // which the server reports as the exact model it resolves to.
  const byokChoice = isByokModelChoice(chosen) && byokProviders.includes(byokModelProvider(chosen))
    ? chosen === `byok:${byokModelProvider(chosen)}` || !PERSONAL_BYOK_MODELS.some((entry) => entry.id === chosen)
      ? defaultByokModelChoice(byokModelProvider(chosen))
      : chosen
    : null;
  const model = selectionErrorCode === null
    ? isApprovedPuffleModel(chosen)
      ? chosen
      : (isPersonalClaudeModelChoice(chosen) ? chosen === "claude" && claudeLinked ? "claude:sonnet" : chosen : null) ?? byokChoice ?? (isByokModelChoice(chosen) ? chosen : null) ?? (
          isPersonalCodexModelChoice(chosen) || codexLinked
            ? personalChoice
            : DEFAULT_PUFFLE_MODEL
        )
    : null;
  const codexOptions = PERSONAL_CODEX_MODELS.filter((entry) => entry.id !== CODEX_MODEL_CHOICE).map(personalCodexOption);
  const options = [
    ...(codexLinked ? codexOptions : [UNLINKED_PERSONAL_OPTION]),
    ...PERSONAL_CLAUDE_MODELS.filter((entry) => claudeLinked ? entry.id !== "claude" : entry.id === "claude")
      .map((entry) => ({ id: entry.id, label: entry.label, provider: "claude", providerLabel: "Anthropic", free: true,
        contextWindow: entry.contextWindow, fastId: null, linked: claudeLinked, ...(entry.reasoning ? {} : { reasoning: false as const }),
        attachmentMediaTypes: [...memory.attachmentCapabilitiesForModel(entry.id).mediaTypes] })),
    ...byokOptions(byokProviders),
    ...served
  ];
  const reasoningEfforts = [...REASONING_EFFORTS];
  if (process.env.PUFFLE_MOCK_MODEL === "1") {
    const info = { executor: "eve", model, reasoningEffort: "none", reasoningEfforts, serviceTier: "mock", options };
    return selectionErrorCode === null ? info : { ...info, selectionErrorCode };
  }
  const serviceTier = isPersonalClaudeModelChoice(model) ? "linked_claude" : isPersonalCodexModelChoice(model) || (model === null && codexLinked)
    ? "linked_codex"
    : isByokModelChoice(model)
      ? "member_api_key"
      : "managed_pattystack";
  const info = {
    executor: "eve",
    model,
    reasoningEffort: reasoningEffort ?? "default",
    reasoningEfforts,
    serviceTier,
    options
  };
  return selectionErrorCode === null ? info : { ...info, selectionErrorCode };
}

/**
 * The model this one is the fast variant of, or null where it is not one. The
 * gateway names a fast variant after the model it belongs to, so the pair is
 * read off the catalog rather than kept as a second list to maintain.
 */
function fastVariantOf(id: string): string | null {
  const base = id.replace(/-fast$/, "");
  if (base === id) return null;
  return PUFFLE_MODEL_CATALOG.some((entry) => entry.id === base) ? base : null;
}

/** This model's fast variant, where the catalog serves one. */
function fastVariant(id: string): string | null {
  const fast = `${id}-fast`;
  return PUFFLE_MODEL_CATALOG.some((entry) => entry.id === fast) ? fast : null;
}

/** The order the picker lists lanes in: strongest first. */
const LANE_ORDER = ["high", "medium", "low"];

function laneRank(tier: string): number {
  const rank = LANE_ORDER.indexOf(tier);
  return rank < 0 ? LANE_ORDER.length : rank;
}

export const AGENT_TOOLS = [
  {
    name: "memory",
    description: "Per-org markdown memory with full-text search.",
    command: "eve tools",
    toolNames: ["memory"],
    required: true,
    hasHealthProbe: false
  },
  {
    name: "its own settings",
    description: "Reads back the model this member picked, this workspace's instructions and skills, and what it is connected to.",
    command: "eve tools",
    toolNames: ["workspace"],
    required: true,
    hasHealthProbe: false
  },
  {
    name: "this workspace's own services",
    description: "Writes code against everything this workspace connected through its own executor, which holds the keys and the rules.",
    command: "eve tools",
    toolNames: ["run"],
    required: false,
    hasHealthProbe: false
  },
  {
    name: "messaging",
    description: "Idempotent outbound delivery to a Slack channel through this workspace's installed app.",
    command: "eve tools",
    toolNames: ["outbound"],
    required: false,
    hasHealthProbe: false
  }
];

export function unauthorized(): Response {
  return Response.json({ ok: false, error: "sign_in_required", reason: "no_session" }, { status: 401 });
}

function refused(orgId: string, code: string): Response {
  const incident = randomUUID();
  console.error("access refused", { orgId, code, incident });
  return Response.json({ ok: false, error: code, incident }, { status: 403 });
}

function refuseWrongPreviewOrganization(caller: ConsoleCaller): Response | null {
  try {
    assertPreviewOrganization(caller.clerkOrgId, process.env);
    return null;
  } catch {
    return refused(caller.orgId, "wrong_preview_organization");
  }
}

function provisioningFailed(orgId: string, cause: unknown): Response {
  if (cause instanceof TenantCapacityError) {
    return Response.json({ ok: false, error: "workspace_exists" }, { status: 403 });
  }
  const incident = randomUUID();
  console.error("tenant provisioning failed", { orgId, incident, cause });
  return Response.json(
    { ok: false, error: "tenant_provisioning_failed", incident, retryable: true },
    { status: 500 }
  );
}
