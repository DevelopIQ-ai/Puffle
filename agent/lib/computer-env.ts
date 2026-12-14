import { REDACTED, secretForms, secretMatcher } from "./secret-forms.ts";
import {
  envVariableValuesToHide,
  givenComputerEnvValues,
  openComputerEnvVariables,
  recordGivenComputerEnvValues,
  type EnvVariableRuntimeScope
} from "./org-env-variables.ts";

/**
 * The workspace environment variables a person put on the computer, in the
 * environment of every command Puffle runs there.
 *
 * This is the one place a value enters the sandbox, and only because a person
 * turned "Available on computer" on for that variable. Once there, the agent
 * and any code it runs can read it, so it is never handed over any other way:
 * not in the command text a provider stores and `ps` shows, not in a file
 * that outlives the command, and not in the output the model reads, which is
 * scrubbed of every form of each value before it leaves this process.
 * A value may outlive its variable in a file a command wrote, so what is
 * hidden is wider than what is given: every value the turn could have put
 * there, and every value the session was ever given, recorded in the tenant
 * database so every runtime instance hides it, not only the one that gave it.
 *
 * Whose variables a command gets follows the same rule as a request with
 * environment variables: the organization's, plus the speaking person's own.
 * The computer backend runs commands long after the route that verified the
 * caller returned, so a hook records the speaker of each session's current
 * turn here, the way the sandbox scope hook records its organization.
 */

const MAX_TRACKED_SESSIONS = 4096;
const speakerBySession = new Map<string, EnvVariableRuntimeScope>();

/**
 * Records whose variables this session's commands get. `memberId` is the
 * verified person speaking, or null for an unattended run or a service,
 * which get the organization's only.
 */
export function rememberComputerEnvScope(sessionId: string, scope: EnvVariableRuntimeScope): void {
  speakerBySession.delete(sessionId);
  speakerBySession.set(sessionId, scope);
  while (speakerBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = speakerBySession.keys().next();
    if (oldest.done === true) break;
    speakerBySession.delete(oldest.value);
  }
}

/**
 * The scope for one computer. A speaker recorded under another organization
 * is never trusted, and a session nobody recorded gets the organization's
 * variables only, so a personal value can only reach that person's own turns.
 */
export function computerEnvScope(orgId: string, sessionId: string): EnvVariableRuntimeScope {
  const recorded = speakerBySession.get(sessionId);
  return recorded !== undefined && recorded.orgId === orgId ? recorded : { orgId, memberId: null };
}

export interface ComputerEnvironment {
  readonly variables: Readonly<Record<string, string>>;
  /** Hides every form of every value in text before the model reads it. */
  readonly scrub: (text: string) => string;
  /** The same, keeping the line breaks a hidden value spans, for reads that select lines afterwards. */
  readonly scrubKeepingLines: (text: string) => string;
  /** The same over bytes read as latin1, one character per byte. */
  readonly scrubBytes: (latin1: string) => string;
  /** How many hidden values bytes read as latin1 hold. */
  readonly countBytes: (latin1: string) => number;
  /** The longest form `scrub` matches, which a stream must hold back across chunks. */
  readonly longestForm: number;
}

export const NO_COMPUTER_ENVIRONMENT: ComputerEnvironment = {
  variables: {},
  scrub: (text) => text,
  scrubKeepingLines: (text) => text,
  scrubBytes: (latin1) => latin1,
  countBytes: () => 0,
  longestForm: 0
};

/** Builds the environment from opened values, hiding those and any others given. */
export function computerEnvironment(
  opened: readonly { name: string; value: string }[],
  alsoHide: readonly string[] = []
): ComputerEnvironment {
  const hidden = [...opened.map((variable) => variable.value), ...alsoHide];
  if (hidden.length === 0) return NO_COMPUTER_ENVIRONMENT;
  const forms = secretForms(hidden);
  return {
    variables: Object.fromEntries(opened.map((variable) => [variable.name, variable.value])),
    ...(() => {
      const text = secretMatcher(forms);
      return { scrub: text.scrub, scrubKeepingLines: text.scrubKeepingLines };
    })(),
    ...(() => {
      const bytes = secretMatcher(forms.map((form) => Buffer.from(form, "utf-8").toString("latin1")));
      return { scrubBytes: bytes.scrub, countBytes: bytes.count };
    })(),
    longestForm: forms.reduce((longest, form) => Math.max(longest, form.length), 0)
  };
}

/**
 * How long one session reuses what it opened. A turn runs many commands and
 * file reads in a row, and each would otherwise wait on two database reads. A
 * variable turned off stops reaching commands within this long.
 */
export const COMPUTER_ENVIRONMENT_REUSE_MS = 10_000;

const openedBySession = new Map<string, { key: string; at: number; environment: Promise<ComputerEnvironment> }>();

/** The store reads and the one write behind an environment. */
export interface ComputerEnvironmentReads {
  /** What commands get now. */
  given(scope: EnvVariableRuntimeScope): Promise<{ name: string; value: string }[]>;
  /** Every stored value the scope could have put on the computer. */
  hidden(scope: EnvVariableRuntimeScope): Promise<string[]>;
  /** Every value this session was ever given, on any instance. */
  earlier(orgId: string, sessionId: string): Promise<string[]>;
  /** Marks the session's given values in use, and records values it is being given for the first time. */
  record(orgId: string, sessionId: string, values: readonly string[]): Promise<void>;
}

/** The least time a given value is kept after the session last used it. */
const GIVEN_VALUE_MIN_KEEP_MINUTES = 30 * 24 * 60;

/**
 * How long a session's given values are kept after it last used them: past
 * the point its computer has gone to sleep and been deleted at the end of its
 * keep window, with a day to spare, and never under thirty days.
 */
export function givenValueKeepMinutes(policy: { idleMinutes: number; keepMinutes: number }): number {
  return Math.max(GIVEN_VALUE_MIN_KEEP_MINUTES, policy.idleMinutes + policy.keepMinutes + 24 * 60);
}

/** The store behind an environment, keeping given values `keepMinutes` past their session's last use. */
export function storeReads(keepMinutes: number): ComputerEnvironmentReads {
  return {
    given: openComputerEnvVariables,
    hidden: envVariableValuesToHide,
    earlier: givenComputerEnvValues,
    record: (orgId, sessionId, values) => recordGivenComputerEnvValues(orgId, sessionId, values, keepMinutes)
  };
}

/**
 * The variables one session's commands get. `open` reads them, in that
 * organization's tenant scope, only when this session has nothing recent for
 * the same speaker; a failed read is never reused.
 */
export async function loadComputerEnvironment(
  orgId: string,
  sessionId: string,
  open: (work: () => Promise<ComputerEnvironment>) => Promise<ComputerEnvironment> = (work) => work(),
  now = Date.now(),
  read: ComputerEnvironmentReads = storeReads(GIVEN_VALUE_MIN_KEEP_MINUTES)
): Promise<ComputerEnvironment> {
  const scope = computerEnvScope(orgId, sessionId);
  const key = `${scope.orgId}:${scope.memberId ?? ""}`;
  const held = openedBySession.get(sessionId);
  if (held !== undefined && held.key === key && now - held.at < COMPUTER_ENVIRONMENT_REUSE_MS) return held.environment;
  const environment = open(async () => {
    const [given, stored, earlier] = await Promise.all([read.given(scope), read.hidden(scope), read.earlier(orgId, sessionId)]);
    const values = given.map((variable) => variable.value);
    // Recorded before any command gets them, so no instance can miss a value
    // it gave, and marked in use so they outlive the files they may be in.
    const fresh = values.filter((value) => !earlier.includes(value));
    if (fresh.length > 0 || earlier.length > 0) await read.record(orgId, sessionId, fresh);
    return computerEnvironment(given, [...stored, ...earlier]);
  });
  openedBySession.delete(sessionId);
  openedBySession.set(sessionId, { key, at: now, environment });
  while (openedBySession.size > MAX_TRACKED_SESSIONS) {
    const oldest = openedBySession.keys().next();
    if (oldest.done === true) break;
    openedBySession.delete(oldest.value);
  }
  environment.catch(() => {
    if (openedBySession.get(sessionId)?.environment === environment) openedBySession.delete(sessionId);
  });
  return environment;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Scrubs raw file bytes, whatever they hold. A reader may decode a log with
 * one stray byte leniently and hand it to a model, so this matches each
 * value's own bytes rather than first deciding whether the file is text. A
 * binary file changes only where it holds a value's exact bytes.
 */
export function scrubBytes(environment: ComputerEnvironment, bytes: Uint8Array): Uint8Array {
  if (environment.longestForm === 0) return bytes;
  // latin1 maps each byte to one character and back, so nothing else moves.
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const scrubbed = environment.scrubBytes(text);
  return scrubbed === text ? bytes : new Uint8Array(Buffer.from(scrubbed, "latin1"));
}

/** How many hidden values the bytes hold, counted as matches, so a value that itself holds the marker still counts. */
function hiddenValueCount(environment: ComputerEnvironment, bytes: Uint8Array): number {
  return environment.countBytes(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1"));
}

/**
 * Whether writing `next` over `current` would replace a hidden value with
 * its marker. The agent only ever sees a file holding a value scrubbed, so
 * writing back what it read drops the value and leaves the marker. A write
 * that keeps every value the file held, or carries no marker, is fine.
 */
export function writeErasesHiddenValue(environment: ComputerEnvironment, current: Uint8Array | null, next: Uint8Array): boolean {
  if (environment.longestForm === 0 || current === null) return false;
  if (!Buffer.from(next.buffer, next.byteOffset, next.byteLength).includes(REDACTED)) return false;
  return hiddenValueCount(environment, next) < hiddenValueCount(environment, current);
}

/** The text of the short-lived file a command loads its environment from. */
export function environmentFileText(variables: Readonly<Record<string, string>>): string {
  return Object.entries(variables).map(([name, value]) => `export ${name}=${shellQuote(value)}\n`).join("");
}

/**
 * The shell step that loads that file and deletes it whatever happens, before
 * anything else in the command runs. A file that would not load fails the
 * command rather than running it without what it was promised.
 */
export function loadEnvironmentFileStep(path: string): string {
  const quoted = shellQuote(path);
  return `{ . ${quoted}; puffle_env_status=$?; rm -f ${quoted}; [ "$puffle_env_status" = 0 ]; }`;
}

/**
 * Scrubs a stream of text chunks. A value split across two chunks would slip
 * past a scrubber that looked at each alone, so the last few characters, one
 * fewer than the longest form, wait for the next chunk before being passed on.
 */
export function streamScrubber(environment: ComputerEnvironment, emit: (text: string) => void): { push(text: string): void; end(): void } {
  if (environment.longestForm === 0) return { push: emit, end: () => undefined };
  const keep = environment.longestForm - 1;
  let pending = "";
  return {
    push(text) {
      const scrubbed = environment.scrub(pending + text);
      let cut = Math.max(0, scrubbed.length - keep);
      // Never split a character that takes two UTF-16 units.
      if (cut > 0 && /[\uDC00-\uDFFF]/.test(scrubbed[cut] ?? "")) cut -= 1;
      pending = scrubbed.slice(cut);
      if (cut > 0) emit(scrubbed.slice(0, cut));
    },
    end() {
      if (pending !== "") emit(environment.scrub(pending));
      pending = "";
    }
  };
}
