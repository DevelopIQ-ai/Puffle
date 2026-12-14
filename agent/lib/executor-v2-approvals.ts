/**
 * Executor v2 approvals: the workspace's rules table and the pause/resume loop
 * over the embedded executor.
 *
 * A v2 program does not fail on approval: `executions.execute` parks the program
 * and resolves to the pending request, and `executions.resume` continues it by
 * request id. The parked program lives only in the open executor's memory, so a
 * pause is answered by the TenantExecutor that is still held open for it, never
 * by a new one. What survives a restart is the run ledger row
 * (`state='awaiting_approval'`) and the SDK's own `executor_tool_approvals` row;
 * both are about fifteen minutes. A pause the process no longer holds is
 * declined on a fresh executor and reported as interrupted rather than run
 * again from the top.
 *
 * The rules live in `puffle_executor_rules`, keyed by org, connector, tool, and
 * owner scope. `org` rows govern the shared connection and are writable only
 * through paths that check workspace admin; `user` rows are the
 * member's own (`member_key` is the same digest `connections` writes for
 * personal connection names). An org `block` always wins: a member's own rule
 * may tighten the workspace's default but never loosen a workspace refusal.
 */
import { createHash } from "node:crypto";
import { query, scopedRead } from "@puffle/memory";
import type { ExecutorInvocationSummary } from "./executor-runs.ts";
import { approvalInputPreview, type ApprovalPreviewField } from "./approval-intent.ts";
import {
  pendingToolContext,
  isV2Tag,
  type EmbeddedExecution,
  type EmbeddedResumeResponse,
  type PendingToolContext,
  type TenantExecutor,
  type ToolCallContext
} from "@puffle/executor";
import { openEmbeddedExecutor } from "./executor-v2.ts";
import { connectionMemberId, privateConnectionName } from "./private-connections.ts";
import { memberId, type OrgCaller } from "./org.ts";
import type { ExecutorPolicy } from "./executor.ts";
import {readFreshMigrationProfile} from "./executor-v2-fresh-profile.ts";
import { migratedPolicyDecision, validateMigratedPolicyProgram, type MigratedPolicyProgram, type MigratedChoice } from "./executor-migrated-policy.ts";
import { executorConnectionIdentity, selectedAccountId } from "./executor-connection-identity.ts";
import { withReviewedReadHint } from "./executor-v2-reviewed.ts";
import { officialRegistration } from "./official-registrations.ts";

export type EmbeddedRuleChoice = "allow" | "ask" | "block";

/**
 * Whether a connector server's own explicit read-only hint counts as a clear
 * lookup. A remote server that marks a tool read-only and not destructive runs
 * without a card; a stdio wrapper runs a local process, so its hints still ask.
 */
export function serverReadHintCounts(connector: string | undefined): boolean {
  if (connector === undefined) return false;
  const registration = officialRegistration(connector);
  return !(registration?.kind === "mcp" && registration.transport === "stdio");
}

/** Defaults follow tool metadata, not guesses from tool names. Saved permissions
 * remain authoritative; verified reads, reviewed reads and a remote server's
 * explicit read-only hint may run, and unknown effects require approval. */
export function embeddedDefaultRule(tool: { name: string; destructive?: boolean | null; readOnly?: boolean | null;
  readOnlyVerified?: boolean; readOnlyReviewed?: boolean; connector?: string }): EmbeddedRuleChoice {
  if (tool.destructive === true) return "block";
  return tool.readOnly === true && (tool.readOnlyVerified === true || tool.readOnlyReviewed === true
    || serverReadHintCounts(tool.connector)) ? "allow" : "ask";
}

/** Personal permissions may tighten a workspace restriction, never loosen it. */
export function embeddedEffectiveRule(
  orgChoice: EmbeddedRuleChoice | null,
  userChoice: EmbeddedRuleChoice | null,
  fallback: EmbeddedRuleChoice
): EmbeddedRuleChoice {
  if (orgChoice === "block" || userChoice === "block") return "block";
  if (orgChoice === "ask" || userChoice === "ask") return "ask";
  return userChoice ?? orgChoice ?? fallback;
}

/** Runtime and inventory share the same precedence for migrated profiles and
 * ordinary workspaces. A default is not an explicit workspace restriction. */
export function embeddedRetainedRule(
  orgChoice: EmbeddedRuleChoice | null,
  userChoice: EmbeddedRuleChoice | null,
  retained: MigratedChoice | null,
  fallback: EmbeddedRuleChoice
): EmbeddedRuleChoice {
  const current = embeddedEffectiveRule(orgChoice, userChoice, retained ?? fallback);
  return embeddedEffectiveRule(current, retained, current);
}

export interface EmbeddedRule {
  connector: string;
  tool: string;
  scope: "org" | "user";
  /** Personal connection-name digest for user rows; "" on org rows. */
  memberKey: string;
  choice: EmbeddedRuleChoice;
  createdBy: string | null;
  updatedBy: string | null;
}

const RULE_CONNECTOR = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const RULE_TOOL = /^[A-Za-z0-9_.-]{1,256}$/u;
const RULE_MEMBER_KEY = /^[a-z0-9]{24}$/u;
const RULE_CHOICES: ReadonlySet<string> = new Set(["allow", "ask", "block"]);

const ruleOf = (row: {
  connector: string;
  tool: string;
  owner_scope: string;
  member_key: string;
  choice: string;
  created_by: string | null;
  updated_by: string | null;
}): EmbeddedRule | null =>
  RULE_CONNECTOR.test(row.connector)
  && RULE_TOOL.test(row.tool)
  && (row.owner_scope === "org" || row.owner_scope === "user")
  && RULE_CHOICES.has(row.choice)
    ? {
        connector: row.connector,
        tool: row.tool,
        scope: row.owner_scope,
        memberKey: row.member_key,
        choice: row.choice as EmbeddedRuleChoice,
        createdBy: row.created_by,
        updatedBy: row.updated_by
      }
    : null;

/** Every rule the workspace holds, for the Plugins page's effective view. */
export async function embeddedRules(orgId: string): Promise<EmbeddedRule[]> {
  const rows = await query<{
    connector: string;
    tool: string;
    owner_scope: string;
    member_key: string;
    choice: string;
    created_by: string | null;
    updated_by: string | null;
  }>(
    `SELECT connector, tool, owner_scope, member_key, choice, created_by, updated_by
     FROM puffle_executor_rules WHERE org_id = $1
     ORDER BY connector, tool, owner_scope, member_key`,
    [orgId]
  );
  return rows.flatMap((row) => {
    const rule = ruleOf(row);
    return rule === null ? [] : [rule];
  });
}

async function readEmbeddedRule(
  orgId: string,
  connector: string,
  tool: string,
  scope: "org" | "user",
  memberKey: string
): Promise<EmbeddedRuleChoice | null> {
  const rows = await query<{ choice: string }>(
    `SELECT choice FROM puffle_executor_rules
     WHERE org_id = $1 AND connector = $2 AND tool = $3 AND owner_scope = $4 AND member_key = $5`,
    [orgId, connector, tool, scope, memberKey]
  );
  const choice = rows[0]?.choice;
  return choice !== undefined && RULE_CHOICES.has(choice) ? (choice as EmbeddedRuleChoice) : null;
}

/** The workspace rule for one tool and, given a member key, that member's own rule, in one read. */
async function readEmbeddedRules(
  orgId: string,
  connector: string,
  tool: string,
  memberKey: string | null
): Promise<{ org: EmbeddedRuleChoice | null; user: EmbeddedRuleChoice | null }> {
  const rows = await query<{ owner_scope: string; choice: string }>(
    `SELECT owner_scope, choice FROM puffle_executor_rules
     WHERE org_id = $1 AND connector = $2 AND tool = $3
       AND ((owner_scope = 'org' AND member_key = '') OR ($4::text IS NOT NULL AND owner_scope = 'user' AND member_key = $4))`,
    [orgId, connector, tool, memberKey]
  );
  const choice = (scope: "org" | "user"): EmbeddedRuleChoice | null => {
    const value = rows.find((row) => row.owner_scope === scope)?.choice;
    return value !== undefined && RULE_CHOICES.has(value) ? (value as EmbeddedRuleChoice) : null;
  };
  return { org: choice("org"), user: memberKey === null ? null : choice("user") };
}

/**
 * The workspace rule for one connector tool, when one exists. Callers recheck it before
 * resuming a parked call so a stale one-time approval cannot reopen a block.
 */
export async function embeddedWorkspaceRule(
  orgId: string,
  connector: string,
  tool: string
): Promise<EmbeddedRuleChoice | null> {
  return readEmbeddedRule(orgId, connector, tool, "org", "");
}

const MIGRATED_POLICY_FRESH_MS = 5_000;

/** Retained private policy state for runtime decisions and their inventory view. */
export async function embeddedMigratedPolicy(orgId: string): Promise<MigratedPolicyProgram | null> {
  // Asked several times per tool call (preflight, every decision, every
  // parked call). A write in this process that names the table drops it at
  // once; an import or repair from another process is seen within
  // MIGRATED_POLICY_FRESH_MS, so a turn never holds a replaced digest.
  const rows = await scopedRead(`embeddedMigratedPolicy:${orgId}`, () => query<{program: unknown}>(
    "SELECT program FROM puffle_executor_migrated_policies WHERE org_id=$1", [orgId]
  ), { freshMs: MIGRATED_POLICY_FRESH_MS, source: "tenant", tables: ["puffle_executor_migrated_policies"] });
  if (!rows.length) return null;
  const program = validateMigratedPolicyProgram(rows[0]!.program);
  if (program.orgId !== orgId) throw new Error("Retained Executor policy scope does not match.");
  return program;
}

/**
 * The answer for one parked call, with a workspace `block` decisive wherever it
 * stands. A call through a member's own profile reads that member's rules;
 * every other call reads the workspace rules.
 */
export async function embeddedRuleDecision(
  orgId: string,
  context: Pick<PendingToolContext, "connector" | "tool" | "scope" | "destructive" | "readOnly" | "readOnlyVerified"> & Partial<Pick<PendingToolContext, "accountLabel" | "profileId">>
    & { readOnlyReviewed?: boolean },
  caller: OrgCaller,
  // Decide as if the call's own scope held an allow rule, which is what an
  // Allow once lifts: everything Always allow would not lift still holds.
  once = false
): Promise<EmbeddedRuleChoice> {
  const retained = await embeddedMigratedPolicy(orgId);
  let migrated: MigratedChoice | null = null;
  const legacyMapped=retained?.accounts.some(a=>a.connector===context.connector&&a.targetName===context.accountLabel&&a.scope===context.scope&&(a.scope==="org"||a.member===memberId(caller)));
  const freshProfile=retained===null||legacyMapped?null:await readFreshMigrationProfile(caller,retained,{connector:context.connector,profileId:context.profileId,profileName:context.accountLabel,scope:context.scope});
  if (retained !== null) {
    // Missing profile context must not collapse an account-specific rule into
    // a connector-wide allow. Validation failures propagate and refuse the call.
    migrated = migratedPolicyDecision(retained, {
      orgId, connector: context.connector, profileName: context.accountLabel ?? null,
      scope: context.scope, member: memberId(caller), tool: context.tool,...(freshProfile?{freshProfile}:{})
    });
  }
  // The workspace rule and, when this call reads it, the member's own rule
  // come from one statement.
  const rules = await readEmbeddedRules(orgId, context.connector, context.tool,
    freshProfile || context.scope === "user" ? connectionMemberId(memberId(caller)) : null);
  const orgChoice = once && context.scope === "org" ? "allow" : rules.org;
  const userChoice = once && context.scope === "user" ? "allow" : rules.user;
  const fallback = embeddedDefaultRule({ name: context.tool, destructive: context.destructive, readOnly: context.readOnly,
    readOnlyVerified: context.readOnlyVerified, readOnlyReviewed: context.readOnlyReviewed, connector: context.connector });
  if(freshProfile){
    const current=embeddedEffectiveRule(orgChoice,userChoice,fallback);
    return embeddedEffectiveRule(current,migrated,current);
  }
  if (context.scope === "user") return embeddedRetainedRule(orgChoice, userChoice, migrated, fallback);
  return embeddedRetainedRule(orgChoice, null, migrated, fallback);
}

/**
 * Pre-authorizes a call the workspace rules already allow, so the connector's
 * own approval declaration never parks it: an allowed call runs once instead
 * of writing an approval row and re-dispatching on resume. Everything else
 * still parks and follows the same rules at the pause. The executor the call
 * runs on, when supplied, lets a reviewed definition's read run by default.
 */
export function approveEmbeddedCall(caller: OrgCaller): (context: ToolCallContext, executor?: TenantExecutor["executor"] | null) => Promise<boolean> {
  return async (context, executor = null) =>
    (await embeddedRuleDecision(caller.orgId, await withReviewedReadHint(executor, caller.orgId, context), caller)) === "allow";
}

/** Insert or replace one rule. The caller has already authorized the scope. */
export async function writeEmbeddedRule(
  orgId: string,
  rule: { connector: string; tool: string; scope: "org" | "user"; memberKey?: string; choice: EmbeddedRuleChoice },
  writer: string
): Promise<void> {
  const memberKey = rule.scope === "user" ? (rule.memberKey ?? "") : "";
  await query(
    `INSERT INTO puffle_executor_rules (org_id, connector, tool, owner_scope, member_key, choice, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     ON CONFLICT (org_id, connector, tool, owner_scope, member_key)
     DO UPDATE SET choice = $6, updated_by = $7, updated_at = now()`,
    [orgId, rule.connector, rule.tool, rule.scope, memberKey, rule.choice, writer]
  );
}

/** Whether the shared workspace rule itself blocks a tool, which no personal choice can lift. */
export async function embeddedWorkspaceBlocks(orgId: string, connector: string, tool: string): Promise<boolean> {
  return await readEmbeddedRule(orgId, connector, tool, "org", "") === "block";
}

/** The query a blocked call belongs to, in the chat a person asked from. */
export interface EmbeddedOnceRun {
  session: string;
  /** The run's code fingerprint: the same query run again has the same one. */
  fingerprint: string;
}

/** How long a blocked query waits for its question to be answered. */
const ONCE_OFFER_SECONDS = 15 * 60;
/** How long an answered Allow once covers its query before it must be asked again. */
const ONCE_GRANT_SECONDS = 10 * 60;

const onceKey = (orgId: string, context: PendingToolContext, caller: OrgCaller, run: EmbeddedOnceRun) =>
  [orgId, run.session, connectionMemberId(memberId(caller)), context.connector, context.tool, context.scope, run.fingerprint,
    context.profileId ?? ""];

/**
 * Answers Allow once for the query that was most recently blocked on this tool
 * in this chat, for the member who chose it, on the account it was blocked on.
 * Only a query a block actually recorded can be allowed, and only that query:
 * a different one asks again. An account of the same query allowed earlier
 * keeps its answer.
 * False when no blocked query is waiting. The caller has already authorized
 * the scope.
 */
export async function grantEmbeddedOnce(
  orgId: string,
  grant: { connector: string; tool: string; scope: "org" | "user"; memberKey: string; sessionId: string }
): Promise<boolean> {
  await query(`DELETE FROM puffle_executor_once_queries WHERE org_id = $1 AND expires_at <= now()`, [orgId]);
  const rows = await query(
    `UPDATE puffle_executor_once_queries SET granted = true, expires_at = now() + make_interval(secs => $7)
     WHERE (org_id, session_id, member_key, connector, tool, owner_scope, fingerprint, profile_id) = (
       SELECT org_id, session_id, member_key, connector, tool, owner_scope, fingerprint, profile_id FROM puffle_executor_once_queries
       WHERE org_id = $1 AND session_id = $2 AND member_key = $3 AND connector = $4 AND tool = $5 AND owner_scope = $6
         AND expires_at > now()
       ORDER BY granted, created_at DESC LIMIT 1)
     RETURNING 1`,
    [orgId, grant.sessionId, grant.memberKey, grant.connector, grant.tool, grant.scope, ONCE_GRANT_SECONDS]
  );
  return rows.length > 0;
}

/**
 * What an Allow once does for this blocked call. "allowed": the person chose
 * Allow once for this same query on this same account, so every call of the
 * tool in it runs, and a retry of it does not ask again. "workspace" or
 * "retained": they chose it, but a rule their choice cannot lift still blocks
 * it, so the answer can say who can lift it. "none": nothing was chosen, and
 * the block is recorded so the question can be answered for this query. Only a
 * person's own call in the chat they asked from has a run here: an automation
 * acting for its owner runs in its own session and passes none.
 */
async function embeddedOnceFor(orgId: string, context: PendingToolContext, caller: OrgCaller,
  run: EmbeddedOnceRun | undefined): Promise<"allowed" | "workspace" | "retained" | "none"> {
  if (caller.principalType !== "user" || run === undefined || !run.session) return "none";
  const key = onceKey(orgId, context, caller, run);
  const rows = await query<{ granted: boolean }>(
    `SELECT granted FROM puffle_executor_once_queries
     WHERE org_id = $1 AND session_id = $2 AND member_key = $3 AND connector = $4 AND tool = $5 AND owner_scope = $6
       AND fingerprint = $7 AND profile_id = $8 AND expires_at > now()`, key);
  if (rows[0]?.granted === true) {
    if (await embeddedRuleDecision(orgId, context, caller, true) !== "block") return "allowed";
    return context.scope === "user" && await embeddedWorkspaceBlocks(orgId, context.connector, context.tool) ? "workspace" : "retained";
  }
  // A new block of this query, or of it on another account, waits for its own
  // answer; an account of it allowed earlier keeps its own row.
  await query(
    `INSERT INTO puffle_executor_once_queries (org_id, session_id, member_key, connector, tool, owner_scope, fingerprint, profile_id, granted, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, now() + make_interval(secs => $9))
     ON CONFLICT (org_id, session_id, member_key, connector, tool, owner_scope, fingerprint, profile_id)
     DO UPDATE SET granted = false, expires_at = EXCLUDED.expires_at, created_at = now()`,
    [...key, ONCE_OFFER_SECONDS]
  );
  return "none";
}

/** A query its Allow once covered finished, so running it again asks again. */
async function finishEmbeddedOnce(orgId: string, caller: OrgCaller, run: EmbeddedOnceRun): Promise<void> {
  await query(
    `DELETE FROM puffle_executor_once_queries WHERE org_id = $1 AND session_id = $2 AND member_key = $3 AND fingerprint = $4 AND granted`,
    [orgId, run.session, connectionMemberId(memberId(caller)), run.fingerprint]
  );
}

/** Remove one rule row, so the tool falls back to its baseline. */
export async function clearEmbeddedRule(
  orgId: string,
  rule: { connector: string; tool: string; scope: "org" | "user"; memberKey?: string }
): Promise<boolean> {
  const memberKey = rule.scope === "user" ? (rule.memberKey ?? "") : "";
  const rows = await query<{ connector: string }>(
    `DELETE FROM puffle_executor_rules
     WHERE org_id = $1 AND connector = $2 AND tool = $3 AND owner_scope = $4 AND member_key = $5
     RETURNING connector`,
    [orgId, rule.connector, rule.tool, rule.scope, memberKey]
  );
  return rows.length > 0;
}

/**
 * The ledger's `paused_call` encoding: `connector.scope.account.tool`. "org"
 * carries the shared account's label ("shared" when it has none); "user"
 * carries the member's personal connection name, which `mayUsePausedCall`
 * resolves to a member digest just like a v1 connection name.
 */
export function embeddedPausedCall(context: PendingToolContext, caller: OrgCaller): string {
  const account =
    context.scope === "org"
      ? sanitizeCallSegment(context.accountLabel) ?? "shared"
      : privateConnectionName(memberId(caller));
  return `${context.connector}.${context.scope}.${account}.${context.tool}`;
}

/** Call segments are split on dots, so a label that survives is punctuation-free. */
function sanitizeCallSegment(label: string | null): string | null {
  if (label === null) return null;
  const clean = label.toLowerCase().replace(/[^a-z0-9_-]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 48);
  return clean.length > 0 ? clean : null;
}

/** Inverse of the encoding for display, best effort. */
export function embeddedCallAccount(call: string): string | null {
  const segment = call.split(".")[2];
  if (segment === undefined || segment === "shared" || segment.startsWith("member")) return null;
  return segment.replace(/[_-]+/gu, " ");
}

export type EmbeddedDriveOutcome =
  | { status: "completed"; outcome: EmbeddedExecution; invocationSummary?: ExecutorInvocationSummary }
  | { status: "parked"; context: PendingToolContext; call: string; preview: ApprovalPreviewField[]; identity: string | null; inputDigest: string }
  | { status: "declined" }
  /** A saved rule asks a person, and the caller chose not to park: the request is declined and nothing waits. */
  | { status: "ask-refused"; context: PendingToolContext }
  /** `onceHeld`: the person chose Allow once, but a rule their choice cannot lift still blocks it. */
  | { status: "blocked"; context: PendingToolContext; onceHeld?: "workspace" | "retained" }
  | { status: "refused"; context: PendingToolContext | null }
  | { status: "input-required" }
  | { status: "unavailable" }
  | { status: "failed"; message: string };

interface HeldEmbeddedRun {
  tenant: TenantExecutor;
  /** The executions caller the program runs as: the run-scope owner key. */
  caller: string;
  /** The member subject pending requests are classified against. */
  subject: string;
  orgId: string;
  context: PendingToolContext & { readOnlyReviewed?: boolean };
  requestId: string;
  expiresAt: number;
  allowServiceApproval: boolean;
  summarizeInvocations?: () => ExecutorInvocationSummary;
  /** The query and chat the program runs for, whose Allow once a later blocked call may use. */
  once?: EmbeddedOnceRun;
  onceUsed?: boolean;
}

/**
 * The executors parked programs are waiting on, by the request id each is
 * paused at. Entries outlive the tool call that created them only until the
 * SDK's own expiry; the sweep drops them rather than holding a dead program's
 * tenant open.
 */
const heldEmbeddedRuns = new Map<string, HeldEmbeddedRun>();

function sweepHeldEmbeddedRuns(now = Date.now()): void {
  for (const [requestId, held] of heldEmbeddedRuns) {
    if (held.expiresAt > now) continue;
    heldEmbeddedRuns.delete(requestId);
    void Promise.resolve(held.tenant.executions.discard(held.caller, requestId)).catch(() => undefined);
    held.tenant.close().catch(() => undefined);
  }
}

/** Whether this process still holds the program parked at `requestId`. */
export function heldEmbeddedRun(requestId: string, ownerKey: string): HeldEmbeddedRun | null {
  sweepHeldEmbeddedRuns();
  const held = heldEmbeddedRuns.get(requestId);
  if (held === undefined) return null;
  // A held program answers only to the caller that started it: another member
  // of the same workspace answering its card cannot continue somebody else's
  // run under their own scope.
  return held.caller === ownerKey ? held : null;
}

/** Exact verified profile context retained with the parked invocation. Display
 * call names are intentionally lossy and cannot identify a migrated account. */
export function heldEmbeddedContext(requestId: string, ownerKey: string): (PendingToolContext & { readOnlyReviewed?: boolean }) | null {
  return heldEmbeddedRun(requestId, ownerKey)?.context ?? null;
}

function holdEmbeddedRun(held: HeldEmbeddedRun): void {
  heldEmbeddedRuns.set(held.requestId, held);
}

function releaseHeldEmbeddedRun(requestId: string): HeldEmbeddedRun | null {
  const held = heldEmbeddedRuns.get(requestId);
  if (held === undefined) return null;
  heldEmbeddedRuns.delete(requestId);
  return held;
}

const ACCEPT: EmbeddedResumeResponse = { action: "accept" };
const DECLINE: EmbeddedResumeResponse = { action: "decline" };

/** The identity of the connection a parked call is on, read from the executor
 * that parked it; null when the call names no profile or account. */
async function pausedConnectionIdentity(tenant: TenantExecutor, paused: EmbeddedExecution): Promise<string | null> {
  if (paused.status !== "approval-required" || paused.invocation.profile === undefined) return null;
  const profileId = paused.invocation.profile;
  try {
    const profile = await tenant.executor.apps.profiles.get({ app: paused.invocation.app as never, profile: profileId as never });
    const accountId = profile === undefined ? null : selectedAccountId(profile);
    return accountId === null ? null : executorConnectionIdentity(profileId, accountId);
  } catch {
    return null;
  }
}

/** A renewed choice carries only while the account and reviewed action still match. */
export function renewalApprovalContextMatches(saved: unknown, current: ToolCallContext): boolean {
  if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return false;
  const prior = saved as Record<string, unknown>;
  return ["connector", "tool", "scope", "accountLabel", "profileId", "profileName", "profileRevision", "deployment",
    "readOnly", "readOnlyVerified", "readOnlyReviewed", "destructive"].every(key =>
      prior[key] === (current as unknown as Record<string, unknown>)[key]);
}

export interface EmbeddedApprovalProfile {
  id: string;
  revision: number;
  deployment: string;
}

/**
 * The paused call's full input, canonical and hashed. A program run again
 * after a restart may build different arguments, and an approval carried to
 * that run covers only the input the person was shown.
 */
export function embeddedInputDigest(input: unknown): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(Object.keys(value as Record<string, unknown>).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])]))
      : value;
  return createHash("sha256").update(JSON.stringify(canonical(input ?? null))).digest("hex");
}

type ApprovedEmbeddedCall = { call: string; context?: unknown; inputDigest?: string } & ({ identity: string } | { profile: EmbeddedApprovalProfile });

async function matchesEmbeddedApproval(tenant: TenantExecutor, paused: EmbeddedExecution, context: PendingToolContext,
  approved: ApprovedEmbeddedCall): Promise<boolean> {
  if (approved.inputDigest !== undefined
    && (paused.status !== "approval-required" || embeddedInputDigest(paused.invocation.input) !== approved.inputDigest)) return false;
  if ("identity" in approved) return await pausedConnectionIdentity(tenant, paused) === approved.identity;
  if (paused.status !== "approval-required" || paused.invocation.profile !== approved.profile.id
    || context.profileId !== approved.profile.id || context.profileRevision !== approved.profile.revision
    || context.deployment !== approved.profile.deployment) return false;
  try {
    const profile = await tenant.executor.apps.profiles.get({ app: paused.invocation.app as never, profile: approved.profile.id as never });
    return profile !== undefined && profile.enabled && profile.status === "ready"
      && profile.revision === approved.profile.revision && selectedAccountId(profile) === null;
  } catch { return false; }
}

/**
 * Runs one program through its parks until it finishes, a person has to be
 * asked, or the workspace's rules refuse it.
 *
 * `start` is the code for a fresh run or a pending request id for a resume.
 * The returned "parked" outcome means the executor is held open under the new
 * request id; every other outcome has already let the run go, and the caller
 * owns `tenant.close()` only in that case.
 */
export async function driveEmbeddedRun(
  caller: OrgCaller,
  tenant: TenantExecutor,
  subject: string,
  runCaller: string,
  start: { code: string } | { requestId: string } | { operation: Parameters<TenantExecutor["executions"]["call"]>[1]; context?: import("@puffle/executor").ToolCallContext },
  signal?: AbortSignal,
  // One person-approved call after a restart, bound to the verified identity
  // (profile and selected account), or the original account-free profile and deployment.
  approved?: ApprovedEmbeddedCall,
  allowServiceApproval = false,
  summarizeInvocations?: () => ExecutorInvocationSummary,
  // A batched read must never leave a parked program behind: a rule that
  // asks is answered no on the spot, and the caller runs it on its own.
  askPolicy: "hold" | "decline" = "hold",
  // The query a person is running in their chat, when it is one: an Allow
  // once they chose for it may lift a block. Unattended runs pass none.
  once?: EmbeddedOnceRun,
  // An Allow once already let a call of this run through before it parked.
  onceUsed = false
): Promise<EmbeddedDriveOutcome> {
  sweepHeldEmbeddedRuns();
  let next: EmbeddedExecution =
    "operation" in start
      ? await tenant.executions.call(runCaller, start.operation, signal, start.context)
      : "code" in start
      ? await tenant.executions.execute(runCaller, start.code, signal)
      : await tenant.executions.resume(runCaller, {
          requestId: start.requestId,
          response: ACCEPT
        }, signal);
  for (;;) {
    if (next.status === "completed") {
      if (onceUsed && once !== undefined && next.execution.ok) await finishEmbeddedOnce(caller.orgId, caller, once);
      return { status: "completed", outcome: next,
        ...(summarizeInvocations ? { invocationSummary: summarizeInvocations() } : {}) };
    }
    if (next.status === "unavailable") return { status: "unavailable" };
    if (next.status === "busy") return { status: "failed", message: "the run is being continued elsewhere." };
    if (next.status === "capacity-exceeded") {
      return { status: "failed", message: "too many runs are already open; try again shortly." };
    }
    if (next.status === "input-required") {
      await tenant.executions.discard(runCaller, next.requestId).catch(() => undefined);
      return { status: "input-required" };
    }
    // approval-required
    const pending = await pendingToolContext(tenant, next, subject);
    if (pending === null) {
      await declineEmbeddedRequest(tenant, runCaller, next.requestId);
      return { status: "refused", context: null };
    }
    const context = await withReviewedReadHint(tenant.executor, caller.orgId, pending);
    const decision = await embeddedRuleDecision(caller.orgId, context, caller);
    // Only the exact operation approved by the person, once, and only on the
    // connection identity it was approved on: a replaced connection, or the
    // same profile switched to another account, is asked again. A later call
    // follows the saved rules.
    // The identity is read only when the call would otherwise ask.
    const exactApproval = decision !== "allow" && decision !== "block" && approved !== undefined
      && embeddedPausedCall(context, caller) === approved.call
      && (approved.context === undefined || renewalApprovalContextMatches(approved.context, context))
      && await matchesEmbeddedApproval(tenant, next, context, approved);
    // A blocked call of a query the person chose Allow once for runs; the
    // person's choice answers any card the call would otherwise show.
    const chosen = decision === "block" ? await embeddedOnceFor(caller.orgId, context, caller, once) : "none";
    if (chosen === "allowed") onceUsed = true;
    if (decision === "allow" || exactApproval || chosen === "allowed") {
      approved = undefined;
      next = await tenant.executions.resume(runCaller, { requestId: next.requestId, response: ACCEPT }, signal);
      continue;
    }
    if (decision === "block") {
      await declineEmbeddedRequest(tenant, runCaller, next.requestId);
      return { status: "blocked", context, ...(chosen === "workspace" || chosen === "retained" ? { onceHeld: chosen } : {}) };
    }
    if (askPolicy === "decline") {
      await declineEmbeddedRequest(tenant, runCaller, next.requestId);
      return { status: "ask-refused", context };
    }
    if (caller.principalType !== "user" && !allowServiceApproval) {
      await declineEmbeddedRequest(tenant, runCaller, next.requestId);
      return { status: "declined" };
    }
    holdEmbeddedRun({
      tenant,
      caller: runCaller,
      subject,
      orgId: caller.orgId,
      context,
      requestId: next.requestId,
      expiresAt: next.expiresAt,
      allowServiceApproval,
      summarizeInvocations,
      once,
      onceUsed
    });
    return { status: "parked", context, call: embeddedPausedCall(context, caller), preview: approvalInputPreview(next.invocation.input),
      inputDigest: embeddedInputDigest(next.invocation.input),
      identity: await pausedConnectionIdentity(tenant, next) };
  }
}

/** Decline one parked request on an executor that may still hold its program. */
async function declineEmbeddedRequest(tenant: TenantExecutor, runCaller: string, requestId: string): Promise<void> {
  await tenant.executions.resume(runCaller, { requestId, response: DECLINE });
}

/**
 * Continues a run a person just allowed.
 *
 * The held executor is the only place the paused program exists, so a miss is
 * a restart the ledger still remembers: the SDK's stored request is declined on
 * a fresh executor and the run is reported interrupted, never replayed.
 */
export async function resumeEmbeddedRun(
  caller: OrgCaller,
  ownerKey: string,
  requestId: string
): Promise<EmbeddedDriveOutcome> {
  const held = heldEmbeddedRun(requestId, ownerKey);
  if (held === null) return { status: "unavailable" };
  // The request just answered no longer holds the executor; a re-park holds it
  // again under the next request id, and every other outcome is done with it.
  heldEmbeddedRuns.delete(requestId);
  if (await embeddedRuleDecision(caller.orgId, held.context, caller) === "block") {
    try { await declineEmbeddedRequest(held.tenant, held.caller, requestId); }
    finally { await held.tenant.close().catch(() => undefined); }
    return { status: "blocked", context: held.context };
  }
  const outcome = await driveEmbeddedRun(caller, held.tenant, held.subject, held.caller, { requestId }, undefined, undefined,
    held.allowServiceApproval, held.summarizeInvocations, "hold", held.once, held.onceUsed);
  if (outcome.status !== "parked") await held.tenant.close().catch(() => undefined);
  return outcome;
}

/**
 * Answers a parked v2 request with a refusal, whether or not this process
 * still holds the program. A held program is discarded and its executor
 * released; a lost one is declined on a fresh executor so the SDK's stored
 * request is settled rather than left to expire.
 */
export async function declineEmbeddedApproval(caller: OrgCaller, ownerKey: string, requestId: string): Promise<void> {
  const held = releaseHeldEmbeddedRun(requestId);
  if (held !== null) {
    try {
      if (held.caller === ownerKey) await declineEmbeddedRequest(held.tenant, held.caller, requestId);
      else await held.tenant.executions.discard(held.caller, requestId);
    } finally {
      await held.tenant.close().catch(() => undefined);
    }
    return;
  }
  const tenant = await openEmbeddedExecutor(caller);
  if (tenant === null) throw new Error("embedded executor is unavailable for approval settlement");
  try {
    await tenant.executor.tools.resume({
      requestId,
      response: DECLINE
    }).catch(cause => {
      // A missing request cannot execute. Transport/storage failures retain
      // the durable declined ID for a later cleanup retry.
      if (!isV2Tag(cause, "ToolApprovalNotFound")) throw cause;
    });
  } finally {
    await tenant.close().catch(() => undefined);
  }
}

/** Drops every held executor. Used by tests and shutdown paths. */
export async function releaseAllEmbeddedRuns(): Promise<void> {
  const held = [...heldEmbeddedRuns.values()];
  heldEmbeddedRuns.clear();
  for (const entry of held) await entry.tenant.close().catch(() => undefined);
}

const RULE_TO_POLICY_ACTION: Record<EmbeddedRuleChoice, string> = {
  allow: "approve",
  ask: "require_approval",
  block: "block"
};

/**
 * The rules table read back in the inventory's own policy shape, so the Plugins
 * page and the effective-permission screen work unchanged for a v2 workspace.
 * Workspace rules apply to every shared account (the `*` connection slot); a
 * member's own rules read back only to that member, under the personal
 * connection name they would appear as.
 */
export function embeddedExecutorRulePolicies(
  rules: EmbeddedRule[],
  member: string | null
): ExecutorPolicy[] {
  const policies: ExecutorPolicy[] = [];
  const memberKey = member === null ? null : connectionMemberId(member);
  const memberConnection = member === null ? null : privateConnectionName(member);
  for (const rule of rules) {
    if (rule.scope === "org") {
      policies.push({
        id: `embedded:${rule.scope}:${rule.connector}:${rule.tool}`,
        pattern: `${rule.connector}.org.*.${rule.tool}`,
        action: RULE_TO_POLICY_ACTION[rule.choice],
        owner: "org"
      });
      continue;
    }
    if (memberKey === null || memberConnection === null || rule.memberKey !== memberKey) continue;
    policies.push({
      id: `embedded:${rule.scope}:${rule.connector}:${rule.tool}:${rule.memberKey}`,
      pattern: `${rule.connector}.user.${memberConnection}.${rule.tool}`,
      action: RULE_TO_POLICY_ACTION[rule.choice],
      owner: "user"
    });
  }
  return policies;
}
