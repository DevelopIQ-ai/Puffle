import { randomUUID } from "node:crypto";
import { getDomain } from "tldts";
import { open, query, seal, transaction } from "@puffle/memory";
import {
  ENV_VARIABLE_BATCH_LIMIT,
  ENV_VARIABLE_NOTE_LIMIT,
  ENV_VARIABLE_SENDABLE_MIN,
  ENV_VARIABLE_VALUE_LIMIT,
  ENV_VARIABLES_PER_SCOPE,
  isValidAllowedHost,
  isValidEnvVariableName,
  maskEmail,
  normalizeAllowedHost,
  type EnvVariableScope,
  type EnvVariableView
} from "./env-variable-contract.ts";

/**
 * A workspace's named environment variables. A value is sealed on the way in,
 * and every read a person or the model can reach returns names, hosts
 * and who changed what. The one exception is `openEnvVariablesForRequest`,
 * which the runtime calls to attach values to an outbound request outside the
 * sandbox; nothing it returns may reach a browser, the model, the sandbox,
 * memory, a receipt or a checkpoint. The other is `openComputerEnvVariables`,
 * for the variables a person put on the computer: those go into the
 * environment of the computer's commands and nowhere else.
 *
 * Organization variables are listed to every member and changed only by the
 * organization's admins. A personal variable is listed to, and changed by,
 * only the member who saved it; admins cannot see it either.
 */

export interface EnvVariableActor {
  /** The verified Clerk user, never a value from the request. */
  userId: string;
  /** True when the verified Clerk role may change organization configuration. */
  canManageOrganization: boolean;
}

export interface EnvVariableInput {
  scope: EnvVariableScope;
  name: string;
  value: string;
  allowedHost?: string;
  /** What it is for. Leaving it out keeps the note a saved variable already has. */
  note?: string;
  /** Whether the computer's commands get it. Leaving it out keeps what a saved variable has, or off for a new one. */
  onComputer?: boolean;
}

export interface EnvVariableChange {
  name?: string;
  allowedHost?: string;
  /** A new value replaces the stored one; leaving it out keeps it. */
  value?: string;
  onComputer?: boolean;
}

export interface EnvVariableList {
  organization: EnvVariableView[];
  personal: EnvVariableView[];
}

export class EnvVariableError extends Error {
  constructor(readonly code: string, readonly status = 400, readonly detail?: string) {
    super(code);
  }
}

interface EnvVariableRow {
  id: string;
  scope: EnvVariableScope;
  owner_id: string;
  name: string;
  allowed_host: string;
  note: string;
  on_computer: boolean;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
}

/** Every column but `sealed_value`, which no read in this module selects. */
const COLUMNS = "id, scope, owner_id, name, allowed_host, note, on_computer, created_by, updated_by, created_at, updated_at";

function view(row: EnvVariableRow): EnvVariableView {
  return {
    id: row.id,
    scope: row.scope,
    name: row.name,
    allowedHost: row.allowed_host,
    note: row.note,
    onComputer: row.on_computer,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

function checkScope(scope: unknown): EnvVariableScope {
  if (scope === "organization" || scope === "personal") return scope;
  throw new EnvVariableError("invalid_scope");
}

function checkName(name: unknown): string {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!isValidEnvVariableName(trimmed)) throw new EnvVariableError("invalid_name", 400, trimmed);
  return trimmed;
}

function checkValue(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new EnvVariableError("value_required", 400, name);
  if (value.length > ENV_VARIABLE_VALUE_LIMIT) throw new EnvVariableError("value_too_long", 400, name);
  return value;
}

function checkHost(host: unknown): string {
  if (host === undefined) return "";
  if (typeof host !== "string") throw new EnvVariableError("invalid_host");
  const normalized = normalizeAllowedHost(host);
  if (!isValidAllowedHost(normalized)) throw new EnvVariableError("invalid_host", 400, normalized);
  return normalized;
}

/** A short label for a person to read. Blank means none. */
function checkNote(note: unknown): string | null {
  if (note === undefined) return null;
  if (typeof note !== "string") throw new EnvVariableError("invalid_note");
  const trimmed = note.trim();
  if (trimmed.length > ENV_VARIABLE_NOTE_LIMIT) throw new EnvVariableError("note_too_long");
  return trimmed;
}

function checkOnComputer(onComputer: unknown): boolean | null {
  if (onComputer === undefined) return null;
  if (typeof onComputer !== "boolean") throw new EnvVariableError("invalid_on_computer");
  return onComputer;
}

/**
 * A value that may be sent somewhere, or put on the computer, has to be long
 * enough to scrub from an answer.
 */
function checkSendable(value: string, allowedHost: string, onComputer: boolean, name: string): void {
  if ((allowedHost !== "" || onComputer) && value.length < ENV_VARIABLE_SENDABLE_MIN) {
    throw new EnvVariableError("value_too_short", 400, name);
  }
}

function requireWrite(scope: EnvVariableScope, actor: EnvVariableActor): void {
  if (scope === "organization" && !actor.canManageOrganization) {
    throw new EnvVariableError("insufficient_permissions", 403);
  }
}

function ownerFor(scope: EnvVariableScope, actor: EnvVariableActor): string {
  return scope === "organization" ? "" : actor.userId;
}

function isUniqueViolation(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "23505";
}

/** The organization's variables and the caller's own, names and hosts only. */
export async function listEnvVariables(orgId: string, actor: EnvVariableActor): Promise<EnvVariableList> {
  const rows = await query<EnvVariableRow>(
    `SELECT ${COLUMNS} FROM org_env_variables
      WHERE org_id = $1 AND (scope = 'organization' OR (scope = 'personal' AND owner_id = $2))
      ORDER BY name`,
    [orgId, actor.userId]
  );
  return {
    organization: rows.filter((row) => row.scope === "organization").map(view),
    personal: rows.filter((row) => row.scope === "personal").map(view)
  };
}

/**
 * Adds one or more variables in one transaction, so a bulk add either saves
 * every line or none of them. A name already in that scope is refused rather
 * than overwritten: replacing a value is an edit, made on purpose.
 */
export async function createEnvVariables(
  orgId: string,
  actor: EnvVariableActor,
  inputs: readonly EnvVariableInput[]
): Promise<EnvVariableView[]> {
  if (inputs.length === 0) throw new EnvVariableError("variables_required");
  if (inputs.length > ENV_VARIABLE_BATCH_LIMIT) throw new EnvVariableError("too_many_variables");
  const checked = inputs.map((input) => {
    const scope = checkScope(input.scope);
    requireWrite(scope, actor);
    const name = checkName(input.name);
    const value = checkValue(input.value, name);
    const allowedHost = checkHost(input.allowedHost);
    const onComputer = checkOnComputer(input.onComputer) ?? false;
    checkSendable(value, allowedHost, onComputer, name);
    return { scope, name, value, allowedHost, onComputer };
  });
  const seen = new Set<string>();
  for (const input of checked) {
    const key = `${input.scope}:${input.name}`;
    if (seen.has(key)) throw new EnvVariableError("duplicate_name", 400, input.name);
    seen.add(key);
  }
  try {
    return await transaction(async () => {
      // Locks are always taken in the same order, so two mixed batches never
      // wait on each other.
      for (const scope of [...new Set(checked.map((input) => input.scope))].sort()) {
        // Two adds to the same list wait for each other, so both cannot pass
        // the limit and name checks against the same count.
        await query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`org_env_variables:${orgId}:${scope}:${ownerFor(scope, actor)}`]);
        const names = checked.filter((input) => input.scope === scope).map((input) => input.name);
        const existing = await query<{ name: string }>(
          `SELECT name FROM org_env_variables WHERE org_id = $1 AND scope = $2 AND owner_id = $3`,
          [orgId, scope, ownerFor(scope, actor)]
        );
        const taken = names.find((name) => existing.some((row) => row.name === name));
        if (taken !== undefined) throw new EnvVariableError("name_taken", 409, taken);
        if (existing.length + names.length > ENV_VARIABLES_PER_SCOPE) {
          throw new EnvVariableError("variable_limit_reached");
        }
      }
      const created: EnvVariableView[] = [];
      for (const input of checked) {
        const [row] = await query<EnvVariableRow>(
          `INSERT INTO org_env_variables (id, org_id, scope, owner_id, name, allowed_host, sealed_value, created_by, updated_by, on_computer)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9)
           RETURNING ${COLUMNS}`,
          [randomUUID(), orgId, input.scope, ownerFor(input.scope, actor), input.name, input.allowedHost, seal(input.value), actor.userId, input.onComputer]
        );
        await clearSavedLoginRejection(orgId, ownerFor(input.scope, actor), input.allowedHost, input.name);
        created.push(view(row));
      }
      return created;
    });
  } catch (cause) {
    if (isUniqueViolation(cause)) throw new EnvVariableError("name_taken", 409);
    throw cause;
  }
}

/**
 * The row the caller may change, locked until the surrounding transaction
 * ends, so an edit always writes over exactly the row it read.
 */
async function visibleRow(orgId: string, actor: EnvVariableActor, id: string): Promise<EnvVariableRow> {
  const [row] = await query<EnvVariableRow>(
    `SELECT ${COLUMNS} FROM org_env_variables
      WHERE org_id = $1 AND id = $2 AND (scope = 'organization' OR (scope = 'personal' AND owner_id = $3))
      FOR UPDATE`,
    [orgId, id, actor.userId]
  );
  // Somebody else's personal variable reads as missing, not as forbidden.
  if (row === undefined) throw new EnvVariableError("not_found", 404);
  requireWrite(row.scope, actor);
  return row;
}

/** Renames, re-hosts or replaces the value of one variable the caller may change. */
export async function updateEnvVariable(
  orgId: string,
  actor: EnvVariableActor,
  id: string,
  change: EnvVariableChange
): Promise<EnvVariableView> {
  try {
    return await transaction(async () => {
      const row = await visibleRow(orgId, actor, id);
      const name = change.name === undefined ? row.name : checkName(change.name);
      const allowedHost = change.allowedHost === undefined ? row.allowed_host : checkHost(change.allowedHost);
      // Pointing a saved value at a new host would let whoever edits it send a
      // value they never saw to a place of their choosing, so the value has to be
      // entered again. Clearing the host only takes it out of Puffle's reach.
      if (allowedHost !== row.allowed_host && allowedHost !== "" && change.value === undefined) {
        throw new EnvVariableError("value_required_for_host", 400, name);
      }
      const onComputer = checkOnComputer(change.onComputer) ?? row.on_computer;
      const value = change.value === undefined ? null : checkValue(change.value, name);
      if (value !== null) {
        checkSendable(value, allowedHost, onComputer, name);
      } else if (onComputer && !row.on_computer) {
        // Opened only to check its length; the value is neither returned nor kept.
        checkSendable(await sealedValueOf(orgId, id), allowedHost, onComputer, name);
      }
      const sealed = value === null ? null : seal(value);
      const [updated] = await query<EnvVariableRow>(
        `UPDATE org_env_variables
            SET name = $3, allowed_host = $4, sealed_value = COALESCE($5, sealed_value), on_computer = $7, updated_by = $6, updated_at = now()
          WHERE org_id = $1 AND id = $2
          RETURNING ${COLUMNS}`,
        [orgId, id, name, allowedHost, sealed, actor.userId, onComputer]
      );
      if (updated === undefined) throw new EnvVariableError("not_found", 404);
      if (value !== null) await clearSavedLoginRejection(orgId, row.owner_id, allowedHost, name);
      return view(updated);
    });
  } catch (cause) {
    if (isUniqueViolation(cause)) throw new EnvVariableError("name_taken", 409, change.name?.trim());
    throw cause;
  }
}

async function sealedValueOf(orgId: string, id: string): Promise<string> {
  const [row] = await query<{ sealed_value: string }>(
    `SELECT sealed_value FROM org_env_variables WHERE org_id = $1 AND id = $2`,
    [orgId, id]
  );
  if (row === undefined) throw new EnvVariableError("not_found", 404);
  return open(row.sealed_value);
}

/**
 * A new email or password for a host gives its login a fresh start with runs
 * that were resting it. Any other value for that host, such as an API key, says
 * nothing about the rejected password, so it leaves the rest in place.
 */
async function clearSavedLoginRejection(orgId: string, owner: string, allowedHost: string, name: string): Promise<void> {
  if (allowedHost === "" || !(LOGIN_PASSWORD_NAME.test(name) || LOGIN_ACCOUNT_NAME.test(name))) return;
  await query(`DELETE FROM saved_login_rejections WHERE org_id = $1 AND owner_id = $2 AND host = $3`, [orgId, owner, allowedHost]);
}

/**
 * Saves one value under a name in one list: a new variable, or a new value
 * and host for the one already there. The chat's secure secret card uses it,
 * so answering a request again replaces the old value instead of failing.
 */
export async function putEnvVariable(orgId: string, actor: EnvVariableActor, input: EnvVariableInput): Promise<EnvVariableView> {
  const scope = checkScope(input.scope);
  requireWrite(scope, actor);
  const name = checkName(input.name);
  const value = checkValue(input.value, name);
  const allowedHost = checkHost(input.allowedHost);
  const onComputer = checkOnComputer(input.onComputer);
  const note = checkNote(input.note);
  const owner = ownerFor(scope, actor);
  return transaction(async () => {
    await query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`org_env_variables:${orgId}:${scope}:${owner}`]);
    const [existing] = await query<{ id: string; on_computer: boolean }>(
      `SELECT id, on_computer FROM org_env_variables WHERE org_id = $1 AND scope = $2 AND owner_id = $3 AND name = $4 FOR UPDATE`,
      [orgId, scope, owner, name]
    );
    checkSendable(value, allowedHost, onComputer ?? existing?.on_computer ?? false, name);
    if (existing !== undefined) {
      const [updated] = await query<EnvVariableRow>(
        `UPDATE org_env_variables
            SET allowed_host = $3, sealed_value = $4, updated_by = $5, note = COALESCE($6, note),
                on_computer = COALESCE($7, on_computer), updated_at = now()
          WHERE org_id = $1 AND id = $2
          RETURNING ${COLUMNS}`,
        [orgId, existing.id, allowedHost, seal(value), actor.userId, note, onComputer]
      );
      await clearSavedLoginRejection(orgId, owner, allowedHost, name);
      return view(updated);
    }
    const [count] = await query<{ total: string }>(
      `SELECT count(*)::text AS total FROM org_env_variables WHERE org_id = $1 AND scope = $2 AND owner_id = $3`,
      [orgId, scope, owner]
    );
    if (Number(count?.total ?? 0) >= ENV_VARIABLES_PER_SCOPE) throw new EnvVariableError("variable_limit_reached");
    const [row] = await query<EnvVariableRow>(
      `INSERT INTO org_env_variables (id, org_id, scope, owner_id, name, allowed_host, sealed_value, created_by, updated_by, note, on_computer)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10)
       RETURNING ${COLUMNS}`,
      [randomUUID(), orgId, scope, owner, name, allowedHost, seal(value), actor.userId, note ?? "", onComputer ?? false]
    );
    await clearSavedLoginRejection(orgId, owner, allowedHost, name);
    return view(row);
  });
}

export async function deleteEnvVariable(orgId: string, actor: EnvVariableActor, id: string): Promise<void> {
  await transaction(async () => {
    await visibleRow(orgId, actor, id);
    await query(`DELETE FROM org_env_variables WHERE org_id = $1 AND id = $2`, [orgId, id]);
  });
}

/** A variable the agent may use: its name and the one host it may go to. */
export interface UsableEnvVariable {
  name: string;
  scope: EnvVariableScope;
  allowedHost: string;
}

/**
 * Whose variables a runtime turn may use: the organization's, plus the
 * personal ones of the verified person speaking. An unattended run has no
 * person, so it gets the organization's only.
 */
export interface EnvVariableRuntimeScope {
  orgId: string;
  memberId: string | null;
}

interface UsableRow {
  name: string;
  scope: EnvVariableScope;
  allowed_host: string;
}

/**
 * When the organization and the person both define a name, the person's own
 * wins: it is the more specific choice, made by the one asking.
 */
function preferPersonal<T extends { name: string; scope: EnvVariableScope }>(rows: readonly T[]): T[] {
  const byName = new Map<string, T>();
  for (const row of rows) {
    const held = byName.get(row.name);
    if (held === undefined || (held.scope === "organization" && row.scope === "personal")) byName.set(row.name, row);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const RUNTIME_FILTER = `org_id = $1 AND allowed_host <> ''
  AND (scope = 'organization' OR (scope = 'personal' AND $2::text IS NOT NULL AND owner_id = $2))`;

/** The variables this turn may use, without values: what the model is told exists. */
export async function usableEnvVariables(scope: EnvVariableRuntimeScope): Promise<UsableEnvVariable[]> {
  const rows = await query<UsableRow>(
    `SELECT name, scope, allowed_host FROM org_env_variables WHERE ${RUNTIME_FILTER} ORDER BY name`,
    [scope.orgId, scope.memberId]
  );
  return preferPersonal(rows).map((row) => ({ name: row.name, scope: row.scope, allowedHost: row.allowed_host }));
}

/**
 * Names this turn could see but cannot use because nobody gave them an
 * allowed host or put them on the computer, so the model can say what to fix
 * instead of "not found".
 */
export async function envVariablesWithoutHost(scope: EnvVariableRuntimeScope): Promise<string[]> {
  const rows = await query<{ name: string }>(
    `SELECT DISTINCT name FROM org_env_variables
      WHERE org_id = $1 AND allowed_host = '' AND NOT on_computer
        AND (scope = 'organization' OR (scope = 'personal' AND $2::text IS NOT NULL AND owner_id = $2))
      ORDER BY name`,
    [scope.orgId, scope.memberId]
  );
  return rows.map((row) => row.name);
}

/**
 * Opens the named variables for one outbound request. Runtime only: the
 * caller attaches the values to the request itself and must never return,
 * log or store them. Names this turn may not use are simply absent.
 */
export async function openEnvVariablesForRequest(
  scope: EnvVariableRuntimeScope,
  names: readonly string[]
): Promise<(UsableEnvVariable & { value: string })[]> {
  if (names.length === 0) return [];
  const rows = await query<UsableRow & { sealed_value: string }>(
    `SELECT name, scope, allowed_host, sealed_value FROM org_env_variables
      WHERE ${RUNTIME_FILTER} AND name = ANY($3::text[])`,
    [scope.orgId, scope.memberId, [...new Set(names)]]
  );
  return preferPersonal(rows).map((row) => ({
    name: row.name,
    scope: row.scope,
    allowedHost: row.allowed_host,
    value: open(row.sealed_value)
  }));
}

const COMPUTER_FILTER = `org_id = $1 AND on_computer
  AND (scope = 'organization' OR (scope = 'personal' AND $2::text IS NOT NULL AND owner_id = $2))`;

/** The names this turn's computer commands get, without values: what the model is told exists there. */
export async function computerEnvVariableNames(scope: EnvVariableRuntimeScope): Promise<string[]> {
  const rows = await query<{ name: string; scope: EnvVariableScope }>(
    `SELECT name, scope FROM org_env_variables WHERE ${COMPUTER_FILTER}`,
    [scope.orgId, scope.memberId]
  );
  return preferPersonal(rows).map((row) => row.name);
}

/**
 * Opens the variables a person put on the computer, for the environment of
 * one command there. Runtime only: the caller hands them to the command and
 * scrubs them from its output, and must never return, log or store them.
 */
export async function openComputerEnvVariables(scope: EnvVariableRuntimeScope): Promise<{ name: string; value: string }[]> {
  const rows = await query<{ name: string; scope: EnvVariableScope; sealed_value: string }>(
    `SELECT name, scope, sealed_value FROM org_env_variables WHERE ${COMPUTER_FILTER}`,
    [scope.orgId, scope.memberId]
  );
  return preferPersonal(rows).map((row) => ({ name: row.name, value: open(row.sealed_value) }));
}

/**
 * Every value this turn could ever have put on the computer, on it now or
 * not, for hiding them from what comes back. A variable switched off or
 * replaced may still sit in a file a command wrote, so the scrubber cannot be
 * limited to the ones commands get today. It returns values, so its only
 * caller is the scrubber; a value too short to scrub is left out.
 */
export async function envVariableValuesToHide(scope: EnvVariableRuntimeScope): Promise<string[]> {
  const rows = await query<{ sealed_value: string }>(
    `SELECT sealed_value FROM org_env_variables
      WHERE org_id = $1 AND (scope = 'organization' OR (scope = 'personal' AND $2::text IS NOT NULL AND owner_id = $2))`,
    [scope.orgId, scope.memberId]
  );
  return rows.map((row) => open(row.sealed_value)).filter((value) => value.length >= ENV_VARIABLE_SENDABLE_MIN);
}

/**
 * The values this session's computer commands were ever given. It returns
 * values, so its only caller is the scrubber.
 */
export async function givenComputerEnvValues(orgId: string, sessionId: string): Promise<string[]> {
  const rows = await query<{ sealed_value: string }>(
    `SELECT sealed_value FROM computer_env_given_values WHERE org_id = $1 AND session_id = $2`,
    [orgId, sessionId]
  );
  return rows.map((row) => open(row.sealed_value));
}

/**
 * Marks this session's given values as still in use, and records values its
 * commands are given for the first time, sealed, for every instance to hide
 * later. A row is dropped only after `keepMinutes` without the session using
 * its computer environment, which the caller sets past the point the
 * session's computer, and its files, must be gone.
 */
export async function recordGivenComputerEnvValues(
  orgId: string,
  sessionId: string,
  values: readonly string[],
  keepMinutes: number
): Promise<void> {
  await query(`UPDATE computer_env_given_values SET used_at = now() WHERE org_id = $1 AND session_id = $2`, [orgId, sessionId]);
  if (values.length === 0) return;
  await query(
    `DELETE FROM computer_env_given_values WHERE org_id = $1 AND used_at < now() - make_interval(mins => $2)`,
    [orgId, Math.ceil(keepMinutes)]
  );
  for (const value of new Set(values)) {
    await query(
      `INSERT INTO computer_env_given_values (id, org_id, session_id, sealed_value) VALUES ($1, $2, $3, $4)`,
      [randomUUID(), orgId, sessionId, seal(value)]
    );
  }
}

/** The names a website login is saved under: `<SITE>_EMAIL` and `<SITE>_PASSWORD`. */
const LOGIN_PASSWORD_NAME = /(?:^|_)(?:PASSWORD|PASS|PWD)$/;
const LOGIN_ACCOUNT_NAME = /(?:^|_)(?:EMAIL|USERNAME|USER|LOGIN)$/;

/** One saved login for a website, in one list. Names and a label only, never a value. */
export interface SavedLoginChoice {
  scope: EnvVariableScope;
  /** The variable that holds the account, or null when only a password is saved. */
  email: string | null;
  password: string;
  /** What the person reads to tell this login apart, such as "Login for acme.com as d***@gmail.com". */
  note: string;
  /** When the login was last saved. */
  savedAt: string;
}

export interface SavedLoginNames {
  /** One per list that holds a usable login, the person's own first. */
  choices: SavedLoginChoice[];
}

interface LoginRow extends UsableRow {
  note: string;
  updated_at: Date;
}

/**
 * The one row in one list that fills a role, or null when there is none or
 * when two candidates make it ambiguous.
 */
function loginRowIn(rows: readonly LoginRow[], scope: EnvVariableScope, pattern: RegExp): LoginRow | null {
  const matches = rows.filter((row) => row.scope === scope && pattern.test(row.name));
  return matches.length === 1 ? matches[0] : null;
}

/**
 * The registrable domain two hosts must share for a login saved on one to be
 * used on the other, such as `premierleague.com` for `account.premierleague.com`
 * and `fantasy.premierleague.com`. Private suffixes count, so two customers of a
 * shared host such as `trycloudflare.com` never share a login.
 */
function registrableDomain(host: string): string | null {
  return getDomain(host, { allowPrivateDomains: true });
}

interface FoundLogin extends SavedLoginChoice {
  /** The host the variables are bound to, which may be a sibling of the host asked for. */
  host: string;
}

/** What a lookup may match besides the exact host. */
export interface SavedLoginLookup {
  /**
   * Also accept a login bound to one other host of the same registrable domain.
   * Only the sign-in step that names the account may ask for this. No step that
   * types a password does, so a password reaches only the host it was saved for.
   */
  siblings?: boolean;
}

/**
 * The saved logins that can answer a sign-in step for one website host. A login
 * bound to this exact host, in either list, always wins. Only when neither list
 * has one, and the caller allowed it, does a login bound to another host of the
 * same registrable domain count. Two passwords in one list at the same tier are
 * ambiguous and count as none.
 */
async function findSavedLogins(scope: EnvVariableRuntimeScope, host: string, lookup: SavedLoginLookup = {}): Promise<FoundLogin[] | null> {
  const exactHost = host.toLowerCase();
  const domain = lookup.siblings === true ? registrableDomain(exactHost) : null;
  const rows = (await query<LoginRow>(
    `SELECT name, scope, allowed_host, note, updated_at FROM org_env_variables WHERE ${RUNTIME_FILTER}
      AND (allowed_host = $3 OR ($4::text IS NOT NULL AND (allowed_host = $4 OR allowed_host LIKE '%.' || $4)))`,
    [scope.orgId, scope.memberId, exactHost, domain]
  )).filter((row) => row.allowed_host === exactHost || (domain !== null && registrableDomain(row.allowed_host) === domain));
  const tier = async (pool: readonly LoginRow[]): Promise<FoundLogin[] | null> => {
    const choices: FoundLogin[] = [];
    for (const list of ["personal", "organization"] as const) {
      const passwords = pool.filter((row) => row.scope === list && LOGIN_PASSWORD_NAME.test(row.name));
      // Two passwords in one list are ambiguous. Falling back to the other list
      // would sign in to an account the person may not mean, so ask them instead.
      if (passwords.length > 1) return null;
      const password = passwords[0];
      if (password === undefined) continue;
      const email = loginRowIn(pool.filter((row) => row.allowed_host === password.allowed_host), list, LOGIN_ACCOUNT_NAME);
      choices.push({
        scope: list,
        email: email?.name ?? null,
        password: password.name,
        note: email?.note || password.note,
        savedAt: password.updated_at.toISOString(),
        host: password.allowed_host
      });
    }
    return choices;
  };
  const exact = await tier(rows.filter((row) => row.allowed_host === exactHost));
  if (exact === null || exact.length > 0) return exact;
  return domain === null ? [] : tier(rows);
}

/**
 * The saved logins for one website host, by name and label only: what the
 * sign-in card may offer to use. A login saved for one site is never offered to
 * an unrelated one: it is bound to this host, or, for the step that only names
 * the account, to another host of the same registrable domain. The person's own
 * list and the organization's each give one choice, and when both do, the
 * person is asked which to use.
 */
export async function savedLoginNames(scope: EnvVariableRuntimeScope, host: string, lookup: SavedLoginLookup = {}): Promise<SavedLoginNames | null> {
  const found = await findSavedLogins(scope, host, lookup);
  if (found === null || found.length === 0) return null;
  return { choices: found.map(({ host: _bound, ...choice }) => choice) };
}

/**
 * Every saved website password this scope may use, for hiding them from
 * output. It returns values, so the only caller is the one that scrubs a script's
 * output before the model reads it. A value never leaves the runtime in any other way.
 */
export async function savedLoginPasswordValues(scope: EnvVariableRuntimeScope): Promise<string[]> {
  const rows = await query<{ name: string; sealed_value: string }>(
    `SELECT name, sealed_value FROM org_env_variables WHERE ${RUNTIME_FILTER}`, [scope.orgId, scope.memberId]);
  return rows.filter((row) => LOGIN_PASSWORD_NAME.test(row.name)).map((row) => open(row.sealed_value)).filter((value) => value.length > 0);
}

/**
 * Opens a website's saved login for the private sign-in form. Server only:
 * the values go into that site's own login form and nowhere else. With two
 * saved logins the caller has to say which list to use; guessing would sign in
 * to the wrong account.
 */
export async function openSavedLogin(
  scope: EnvVariableRuntimeScope,
  host: string,
  list?: EnvVariableScope,
  lookup: SavedLoginLookup = {}
): Promise<{ email: string | null; password: string } | null> {
  const found = await findSavedLogins(scope, host, lookup);
  if (found === null || found.length === 0) return null;
  const choice = list === undefined ? (found.length === 1 ? found[0] : undefined) : found.find((item) => item.scope === list);
  if (choice === undefined) return null;
  const rows = await query<{ name: string; sealed_value: string }>(
    `SELECT name, sealed_value FROM org_env_variables
      WHERE org_id = $1 AND scope = $2 AND owner_id = $3 AND allowed_host = $4 AND name = ANY($5::text[])`,
    [scope.orgId, choice.scope, choice.scope === "organization" ? "" : scope.memberId, choice.host,
      [choice.password, ...(choice.email === null ? [] : [choice.email])]]
  );
  const valueOf = (name: string | null) => {
    const row = rows.find((candidate) => candidate.name === name);
    return row === undefined ? null : open(row.sealed_value);
  };
  const password = valueOf(choice.password);
  if (password === null) return null;
  return { email: valueOf(choice.email), password };
}

/**
 * `acme.com` becomes ACME_COM, so two sites never share a variable name. A dot
 * is one underscore and a hyphen is two, so `a-b.example.com` and
 * `a.b.example.com` stay apart. Saving a second site's login must not
 * overwrite the first site's value or host.
 */
export function websiteLoginName(host: string, role: "EMAIL" | "PASSWORD"): string {
  const site = host.toUpperCase().replace(/-/g, "__").replace(/[^A-Z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return `${/^[0-9]/.test(site) ? "SITE_" : ""}${site}_${role}`;
}

/**
 * Saves the email and password a person typed into the sign-in card as
 * environment variables bound to that website's host, so the next sign-in
 * there needs no card. Either field may be absent: a two-step sign-in asks for
 * them one at a time. Returns the names it wrote.
 */
export async function saveWebsiteLogin(
  orgId: string,
  actor: EnvVariableActor,
  input: { host: string; scope: EnvVariableScope; email?: string; password?: string }
): Promise<string[]> {
  const host = normalizeAllowedHost(input.host);
  if (host === "" || !isValidAllowedHost(host)) throw new EnvVariableError("invalid_host", 400, host);
  const note = input.email === undefined
    ? `Login for ${host}`
    : `Login for ${host} as ${maskEmail(input.email)}`;
  // One transaction, so an email never replaces the saved account when the
  // password write fails, and a concurrent save to the same list waits for both.
  return transaction(async () => {
    const written: string[] = [];
    for (const [role, value] of [["EMAIL", input.email], ["PASSWORD", input.password]] as const) {
      if (value === undefined) continue;
      const name = websiteLoginName(host, role);
      await putEnvVariable(orgId, actor, { scope: input.scope, name, value, allowedHost: host, note });
      written.push(name);
    }
    return written;
  });
}

/** How long a typed login waits for the website to confirm it before it is dropped. */
const PENDING_LOGIN_SAVE_TTL = "30 minutes";

/**
 * Holds the login a person typed with "Save for future sessions" until the
 * website confirms the account. Nothing reaches their variables before that, so
 * a mistyped password never replaces a login that works. A two-step sign-in
 * adds the email and then the password to the same row.
 */
export async function stagePendingLoginSave(
  orgId: string,
  actor: EnvVariableActor,
  sessionId: string,
  input: { host: string; scope: EnvVariableScope; email?: string; password?: string }
): Promise<void> {
  const host = normalizeAllowedHost(input.host);
  if (host === "" || !isValidAllowedHost(host)) throw new EnvVariableError("invalid_host", 400, host);
  const scope = checkScope(input.scope);
  requireWrite(scope, actor);
  if (input.email === undefined && input.password === undefined) return;
  await query(`DELETE FROM pending_login_saves WHERE org_id = $1 AND updated_at < now() - $2::interval`, [orgId, PENDING_LOGIN_SAVE_TTL]);
  await query(
    `INSERT INTO pending_login_saves (org_id, session_id, member_id, host, scope, sealed_email, sealed_password)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (org_id, session_id, member_id, host) DO UPDATE SET
       scope = EXCLUDED.scope,
       sealed_email = COALESCE(EXCLUDED.sealed_email, pending_login_saves.sealed_email),
       sealed_password = COALESCE(EXCLUDED.sealed_password, pending_login_saves.sealed_password),
       updated_at = now()`,
    [orgId, sessionId, actor.userId, host, scope,
      input.email === undefined ? null : seal(input.email), input.password === undefined ? null : seal(input.password)]
  );
}

/**
 * Saves the login held for this chat and host, once the website has confirmed
 * the account. Returns null when nothing is held or it expired. The held row is
 * removed in the same transaction as the save, so a failed save keeps it for
 * the caller to discard and a good one saves it exactly once.
 */
export async function commitPendingLoginSave(
  orgId: string,
  actor: EnvVariableActor,
  sessionId: string,
  host: string
): Promise<{ scope: EnvVariableScope; names: string[] } | null> {
  return transaction(async () => {
    const [row] = await query<{ scope: EnvVariableScope; sealed_email: string | null; sealed_password: string | null }>(
      `DELETE FROM pending_login_saves
        WHERE org_id = $1 AND session_id = $2 AND member_id = $3 AND host = $4 AND updated_at >= now() - $5::interval
        RETURNING scope, sealed_email, sealed_password`,
      [orgId, sessionId, actor.userId, normalizeAllowedHost(host), PENDING_LOGIN_SAVE_TTL]
    );
    if (row === undefined) return null;
    const names = await saveWebsiteLogin(orgId, actor, {
      host, scope: row.scope,
      ...(row.sealed_email === null ? {} : { email: open(row.sealed_email) }),
      ...(row.sealed_password === null ? {} : { password: open(row.sealed_password) })
    });
    return { scope: row.scope, names };
  });
}

/** Drops what a chat held for a sign-in that was cancelled or failed. */
export async function discardPendingLoginSave(orgId: string, memberId: string, sessionId: string, host?: string): Promise<void> {
  await query(
    `DELETE FROM pending_login_saves WHERE org_id = $1 AND session_id = $2 AND member_id = $3 AND ($4::text IS NULL OR host = $4)`,
    [orgId, sessionId, memberId, host === undefined ? null : normalizeAllowedHost(host)]
  );
}

/** How long a rejected saved login rests before a run may try it again. */
export const SAVED_LOGIN_REJECTION_REST = "1 hour";

const rejectionOwner = (scope: EnvVariableRuntimeScope, list: EnvVariableScope): string => list === "organization" ? "" : scope.memberId ?? "";

/** Remembers that a website turned a saved login away, so runs stop retrying it. */
export async function recordSavedLoginRejection(scope: EnvVariableRuntimeScope, host: string, list: EnvVariableScope): Promise<void> {
  if (list === "personal" && scope.memberId === null) return;
  await query(
    `INSERT INTO saved_login_rejections (org_id, owner_id, host) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, owner_id, host) DO UPDATE SET rejected_at = now()`,
    [scope.orgId, rejectionOwner(scope, list), host.toLowerCase()]
  );
}

/** True while that login's last rejection is recent. */
export async function savedLoginRecentlyRejected(scope: EnvVariableRuntimeScope, host: string, list: EnvVariableScope): Promise<boolean> {
  if (list === "personal" && scope.memberId === null) return false;
  const rows = await query<{ owner_id: string }>(
    `SELECT owner_id FROM saved_login_rejections
      WHERE org_id = $1 AND owner_id = $2 AND host = $3 AND rejected_at > now() - $4::interval`,
    [scope.orgId, rejectionOwner(scope, list), host.toLowerCase(), SAVED_LOGIN_REJECTION_REST]
  );
  return rows.length > 0;
}
