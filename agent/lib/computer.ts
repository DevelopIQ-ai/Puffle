import { createHash } from "node:crypto";
import { desktopAppearanceCommand } from "./desktop-appearance.ts";
import { browserEvent, browserSwallowed } from "./browser-trace.ts";
import { identifyComputerStartup, timeComputerStartup } from "./computer-startup-diagnostics.ts";
import {
  MachineNotRecoverableError,
  computeProvider,
  type Machine,
  type MachineIdlePolicy,
  type MachineSpec
} from "./compute-provider.ts";
import { recordComputerEvent } from "./computer-log.ts";
import { computerIdleMinutes } from "./computer-idle.ts";
import { COMPUTER_LOOKUP_TIMEOUT_MS, traceComputerStep } from "./computer-attach-trace.ts";
import { resolveSandboxBackendChoice } from "./sandbox-backend.ts";
import { isOrgScope } from "./sandbox-scope.ts";
import type { SessionComputerIdentity } from "./sandbox-scope.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";
import { cloudBrowserConfigured, cloudBrowserEnabled, cloudBrowserLiveView, cloudBrowserRecordingView, stopCloudBrowser, type CloudBrowserRecordingView } from "./browser-cloud.ts";
import {
  keepBrowserCookiesFresh,
  restoreBrowserCookies,
  restoreBrowserCookiesLive,
  saveBrowserCookies,
  type CookieComputer,
  type CookieOwner
} from "./browser-cookies.ts";
import {
  BROWSER_CHROME_BINARY as CHROME_BINARY,
  BROWSER_CHROME_CDP_PORT as BROWSER_CDP_PORT,
  BROWSER_CHROME_DEB_PATH as CHROME_DEB_PATH,
  BROWSER_CHROME_DEB_URL as CHROME_DEB_URL,
  BROWSER_CHROME_FLAGS,
  BROWSER_CHROME_PROCESS as CHROME_PROCESS,
  BROWSER_CHROME_PROFILE as BROWSER_PROFILE,
  ownedDirectoryCommand,
  rootCommand
} from "./browser-harness-manifest.mjs";

/**
 * One org, one computer, and one place that knows how to find it.
 *
 * The name is the whole reuse mechanism: a scope always maps to the same
 * machine, so the agent's sandbox backend, the console's desktop pane, and the
 * model's computer-use tool all reach the same machine without any of them
 * storing a provider id. This module owns that mapping plus the lifecycle around
 * it (wake, desktop, viewer url), all of it through `compute-provider.ts`: which
 * provider that is, and how it says any of this, is `compute-daytona.ts`. The
 * eve session mapping lives next door in `compute-backend.ts`.
 */
export const DESKTOP_PORT = 6080;

const DESKTOP_URL_TTL_SECONDS = 3600;
const START_TIMEOUT_SECONDS = 300;
const CREATE_TIMEOUT_SECONDS = 600;
const DEFAULT_CPU = 4;
const DEFAULT_MEMORY_GB = 16;
const DEFAULT_DISK_GB = 20;
/**
 * An organization-wide computer is archived at the idle boundary, so stopped
 * storage cannot keep accumulating provider cost; the next explicit activity
 * wakes the persistent filesystem again.
 */
const DEFAULT_ARCHIVE_MINUTES = 15;
/**
 * How long a chat's computer is kept after its chat last used it, asleep the
 * whole time: two weeks, the same window Devin keeps a sleeping session. Its
 * files, commits and open windows are there when the chat comes back inside
 * it; after it, the chat starts on a clean machine. Every use starts the count
 * over. Paused or stopped, a kept machine is billed to us for its disk alone.
 */
const DEFAULT_KEEP_MINUTES = 14 * 24 * 60;
const DISABLED = 0;
const NEVER = -1;
const NAME_LIMIT = 63;
const DIGEST_LENGTH = 12;
const TRANSITION_POLL_MS = 2000;
const TRANSITION_TIMEOUT_MS = 300_000;
/** Where the sandbox's desktop lives; x11vnc and noVNC are both pointed at it. */
const DESKTOP_DISPLAY = ":0";
const BROWSER_LOG = "/tmp/puffle-browser.log";
const BROWSER_TIMEOUT_SECONDS = 300;
const BROWSER_LOCK_WAIT_SECONDS = 280;
/** Closes chrome's window the way a person would, so chrome exits cleanly. */
const WINDOW_TOOL = "wmctrl";
const CLOSE_WAIT_SECONDS = 20;
const CLOSE_TIMEOUT_SECONDS = 60;
/** How long a wake waits for chrome's window to be drawn before giving up on it. */
const WINDOW_WAIT_SECONDS = 20;

export interface ComputerResources {
  readonly cpu: number;
  readonly memoryGb: number;
  readonly diskGb: number;
}

/**
 * What the console can say about an org's computer without lying:
 * `ready` has a url to view, `asleep` exists but is not burning compute,
 * `absent` has never been created, and `disabled` means this deployment has no
 * Daytona configured at all.
 */
export type ComputerState = "ready" | "asleep" | "absent" | "disabled";

/** The remote browser's provider-hosted live page, while this session drives a cloud browser. */
export interface CloudBrowserScreen {
  /** Null while the active provider browser is preparing its live page. */
  readonly url: string | null;
  readonly expiresAt: string | null;
  /** Where the pane drives the live browser directly (screen and input on one ordered channel); null until the browser is live. */
  readonly controlUrl?: string | null;
  /** The provider's recorded session once the browser is gone: the pane replays it as the browser screen. */
  readonly recording?: CloudBrowserRecordingView;
  /** A recording exists but the provider is still processing it: the pane keeps polling rather than ending. */
  readonly recordingPending?: boolean;
}

export interface ComputerView {
  readonly state: ComputerState;
  readonly name: string | null;
  /** Signed noVNC url for the machine's desktop, present only when the state is `ready`. */
  readonly url: string | null;
  readonly expiresAt: string | null;
  /** A second screen the pane can switch to: the cloud browser's live view, which is a hosted page rather than the machine's noVNC socket. */
  readonly browser?: CloudBrowserScreen;
}

/**
 * The snapshot a computer is created from, when this deployment has one.
 *
 * Chats run on linux vms, and a class is a property of the snapshot rather than
 * of the create call, so this names a linux vm snapshot. It carries the cpu,
 * memory and disk too, which is why `PUFFLE_SANDBOX_CPU` and its siblings only
 * apply to the image path, where Daytona builds a container.
 * `scripts/ensure-computer-snapshot.mjs` builds the snapshot.
 */
export function computerSnapshot(): string | null {
  const raw = process.env.PUFFLE_SANDBOX_SNAPSHOT;
  return raw === undefined || raw.length === 0 ? null : raw;
}

/** True only when this deployment runs chats on Daytona computers. */
export function computerConfigured(): boolean {
  try {
    return resolveSandboxBackendChoice() === "daytona";
  } catch {
    return false;
  }
}

/**
 * Which scopes may have a computer at all, from `PUFFLE_COMPUTER_ORGS`.
 *
 * A computer is a real machine with a real bill, and every test org, demo org
 * and unscoped internal schedule would otherwise get one the first time its
 * turn touched a shell. So the answer is an explicit list of orgs rather than
 * "whoever asks": unset allows nobody, `*` allows every org, and a scope that
 * stands in for an org rather than naming one (a session with no verified org)
 * is refused even under `*`, because that would be a container per session.
 */
export function computerAllowed(scope: string): boolean {
  if (!isOrgScope(scope)) return false;
  // org-zero is the local development fallback, not a real customer, and must
  // never be given a persistent Daytona computer.
  if (scope === "org-zero") return false;
  const allowed = (process.env.PUFFLE_COMPUTER_ORGS ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  if (allowed.length === 0) return false;
  if (allowed.includes("*")) return true;
  return allowed.includes(scope.toLowerCase());
}

/** Configured for this deployment, and permitted for this scope. */
export function computerEnabled(scope: string): boolean {
  return computerConfigured() && computerAllowed(scope);
}

/** Session VMs remain disabled until the operator has activated keyed billing. */
export function sessionComputerAdmissionEnabled(): boolean {
  return process.env.PUFFLE_SESSION_COMPUTERS_ENABLED === "1";
}

/**
 * Provider names allow lowercase alphanumerics and dashes, and the scope is an
 * org slug or an eve session key, so anything else collapses to a dash. The
 * name has to be stable for a given scope, because it is how the computer is
 * found again, and unique per scope, because it is also the only thing keeping
 * one org off another org's disk. The name is capped at 63 characters, so a
 * scope that would overflow keeps a readable head and carries a digest of the
 * whole scope rather than being truncated into somebody else's name.
 */
export function sandboxNameForScope(scope: string): string {
  return sandboxNameWithPrefix(scope, process.env.PUFFLE_SANDBOX_NAME_PREFIX ?? "puffle");
}

function sandboxNameWithPrefix(scope: string, prefix: string): string {
  const slug = scope
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const name = `${prefix}-${slug}`;
  if (name.length <= NAME_LIMIT) return name;
  const digest = createHash("sha256").update(scope).digest("hex").slice(0, DIGEST_LENGTH);
  return `${name.slice(0, NAME_LIMIT - DIGEST_LENGTH - 1)}-${digest}`;
}

/** A versioned session computer has an opaque provider name. */
export function sandboxNameForIdentity(identity: SessionComputerIdentity): string {
  return sandboxNameForScope(identity.machineKey);
}

function privacyHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

/** The label names, without the namespace a sandbox was labelled under. */
function sessionComputerLabelValues(identity: SessionComputerIdentity): Record<string, string> {
  return {
    "identity-version": String(identity.version),
    "machine-key": identity.machineKey,
    "org-hash": privacyHash(identity.orgId),
    "session-hash": privacyHash(identity.sessionId),
    "owner-generation": String(identity.ownerGeneration)
  };
}

export function sessionComputerLabels(identity: SessionComputerIdentity): Record<string, string> {
  return Object.fromEntries(
    Object.entries(sessionComputerLabelValues(identity)).map(([name, value]) => [`puffle.${name}`, value])
  );
}

function sandboxLabel(sandbox: Machine, name: string): string | undefined {
  return sandbox.labels[`puffle.${name}`];
}

/** Whether the provider is saying the machine, or a file on it, is not there. */
export function isNotFound(error: unknown): boolean {
  return computeProvider().isNotFound(error);
}

export class SandboxOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxOwnershipError";
  }
}

/** A verified session computer was deleted at the end of its keep window. */
export class SandboxRetentionExpiredError extends Error {
  constructor() {
    super("verified session computer was deleted at the end of its keep window");
    this.name = "SandboxRetentionExpiredError";
  }
}

/**
 * Provider ids this process has already been told no longer exist.
 *
 * Eve keeps the session state captured when the computer was first attached, so
 * a session whose computer was later recreated hands back the old id on every
 * resume. A deleted id never comes back, so after the first miss the attach
 * goes straight to the lookup by name instead of asking for the dead id again.
 * The name lookup still checks every ownership label.
 */
const expiredSandboxIds = new Set<string>();
const EXPIRED_SANDBOX_ID_LIMIT = 1_000;

function rememberExpiredSandbox(sandboxId: string): void {
  if (expiredSandboxIds.size >= EXPIRED_SANDBOX_ID_LIMIT) {
    const oldest = expiredSandboxIds.values().next().value;
    if (oldest !== undefined) expiredSandboxIds.delete(oldest);
  }
  expiredSandboxIds.add(sandboxId);
}

export class UnrecoverableSandboxError extends Error {
  readonly sandboxId: string;
  readonly sandboxName: string;

  constructor(sandboxId: string, sandboxName: string, reason?: string) {
    super(
      `sandbox ${sandboxName} (${sandboxId}) is not in a recoverable state` +
        (reason ? `: ${reason}` : "")
    );
    this.name = "UnrecoverableSandboxError";
    this.sandboxId = sandboxId;
    this.sandboxName = sandboxName;
  }
}

function verifySandboxOwnership(sandbox: Machine, scope: string, sandboxId?: string): void {
  const expectedName = sandboxNameForScope(scope);
  if (sandbox.id === undefined || sandbox.id.length === 0) {
    throw new SandboxOwnershipError(`sandbox id missing for ${scope}`);
  }
  if (sandboxId !== undefined && sandbox.id !== sandboxId) {
    throw new SandboxOwnershipError(
      `sandbox id mismatch for ${scope}: expected ${sandboxId}, got ${sandbox.id}`
    );
  }
  if (sandbox.name !== expectedName) {
    throw new SandboxOwnershipError(
      `sandbox name mismatch for ${scope}: expected ${expectedName}, got ${sandbox.name ?? ""}`
    );
  }
  const actualScope = sandboxLabel(sandbox, "scope") ?? "";
  if (actualScope !== scope) {
    throw new SandboxOwnershipError(
      `sandbox scope label mismatch for ${scope}: got ${actualScope}`
    );
  }
}

function verifySessionSandboxOwnership(
  sandbox: Machine,
  identity: SessionComputerIdentity,
  sandboxId?: string
): void {
  if (sandbox.id === undefined || sandbox.id.length === 0) {
    throw new SandboxOwnershipError("sandbox id missing for session computer");
  }
  if (sandboxId !== undefined && sandbox.id !== sandboxId) {
    throw new SandboxOwnershipError("recovered session computer id does not match");
  }
  if (sandbox.name !== sandboxNameForScope(identity.machineKey)) {
    throw new SandboxOwnershipError("session computer name does not match");
  }
  for (const [name, expected] of Object.entries(sessionComputerLabelValues(identity))) {
    if (sandboxLabel(sandbox, name) !== expected) {
      throw new SandboxOwnershipError(`session computer puffle.${name} label does not match`);
    }
  }
}

export async function findOwnedComputer(scope: string, identity?: SessionComputerIdentity): Promise<Machine | null> {
  let machine: Machine;
  try {
    machine = await computeProvider().machines.find(sandboxNameForScope(scope));
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  if (identity === undefined) verifySandboxOwnership(machine, scope);
  else verifySessionSandboxOwnership(machine, identity);
  return machine;
}

/**
 * A turn can arrive while the machine is mid-transition, most often because the
 * idle stop fired a moment earlier, and a provider refuses a lifecycle call
 * while a state change is in progress. Waiting for the transition to land before
 * asking again is what makes a wake reliable rather than a race.
 */
export async function ensureStarted(sandbox: Machine): Promise<void> {
  const state = sandbox.state;
  if (state === "started") return;
  if (state === "archived" || state === "stopped" || state === "paused") {
    await sandbox.start(START_TIMEOUT_SECONDS);
    return;
  }
  if (state === "failed") {
    if (sandbox.recoverable === false) {
      throw new UnrecoverableSandboxError(sandbox.id, sandbox.name, sandbox.failureReason);
    }
    try {
      await sandbox.recover();
      return;
    } catch (error) {
      if (error instanceof MachineNotRecoverableError) {
        throw new UnrecoverableSandboxError(sandbox.id, sandbox.name, sandbox.failureReason);
      }
      throw error;
    }
  }
  if (state === "stopping" || state === "archiving") {
    await sandbox.waitUntilStopped();
    await sandbox.start(START_TIMEOUT_SECONDS);
    return;
  }
  // A pause is not a stop, so `waitUntilStopped` would never see its end state.
  if (state === "pausing") {
    await waitUntilSettled(sandbox, "pausing");
    await sandbox.start(START_TIMEOUT_SECONDS);
    return;
  }
  if (state === "resuming") {
    await waitUntilSettled(sandbox, "resuming");
    if (sandbox.state !== "started") await sandbox.start(START_TIMEOUT_SECONDS);
    return;
  }
  await sandbox.waitUntilStarted();
}

/** Polls a machine out of one transitional state, without asserting where it lands. */
async function waitUntilSettled(sandbox: Machine, transition: string): Promise<void> {
  const deadline = Date.now() + TRANSITION_TIMEOUT_MS;
  while (sandbox.state === transition) {
    if (Date.now() >= deadline) {
      throw new Error(`sandbox ${sandbox.name} is still ${transition} after ${TRANSITION_TIMEOUT_MS / 1000}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, TRANSITION_POLL_MS));
    await sandbox.refresh();
  }
}

/**
 * Xvfb, xfce, x11vnc and noVNC run as supervised processes inside the machine
 * rather than as part of its image, and a stop takes them down with the rest of
 * it. Starting them is idempotent, so every wake asks, and every wake leaves a
 * browser on the desktop it just brought up. A machine whose provider offers no
 * desktop still gets its browser, which is what the harness drives.
 */
export async function ensureDesktop(
  sandbox: Machine,
  owner: CookieOwner | null = null,
  options?: { readonly browser?: BrowserWait }
): Promise<void> {
  // the logins are files, so they are read back while the screen comes up
  const screen = timeComputerStartup("puffle", "desktop.prepare", () => startScreen(sandbox));
  const browser = timeComputerStartup("puffle", "browser.prepare", () => prepareBrowser(sandbox, owner, screen));
  if (options?.browser === "detached") {
    // the browser half reports its own failure; the screen's is reported here
    void screen.catch((cause: unknown) => {
      console.error("computer desktop start failed", { computer: sandbox.name, cause });
    });
    return;
  }
  await screen;
  if (options?.browser === "behind") return;
  await browser;
}

async function startScreen(sandbox: Machine): Promise<void> {
  if (sandbox.desktop !== null && !(await sandbox.desktop.running())) await sandbox.desktop.start();
}

/**
 * Whether a caller needs the browser on the desktop before it returns.
 *
 * Someone watching the screen needs the screen, which is up in a couple of
 * seconds, while installing the person's logins and drawing chrome's window take
 * ten more. `behind` hands the screen over and leaves that running, so a person
 * opening the pane watches chrome arrive instead of waiting on a blank pane for
 * it. Anything that drives the browser waits for it. `detached` waits for
 * neither: a turn that only reads and writes files or runs commands does not
 * look at the screen, so both are left starting behind it.
 */
export type BrowserWait = "wait" | "behind" | "detached";

/**
 * One piece of browser work per machine at a time, keyed by machine.
 *
 * The logins have to be in the profile before chrome opens it, because chrome
 * reads the cookie database once and then owns it, and reading the profile back
 * out while a restore is still writing it would store a login state that was
 * never on the screen. So preparing the browser and saving its logins both join
 * one queue per machine rather than checking whether the other is running:
 * whoever is second waits for the first and then does its own half, and every
 * half is idempotent.
 */
const browserWork = new Map<string, Promise<unknown>>();

function queueBrowserWork<T>(machineId: string | undefined, work: () => Promise<T>): Promise<T> {
  if (machineId === undefined) return work();
  const ahead = browserWork.get(machineId) ?? Promise.resolve();
  const queued = ahead.catch(() => undefined).then(work);
  browserWork.set(machineId, queued);
  void queued.catch(() => undefined).finally(() => {
    if (browserWork.get(machineId) === queued) browserWork.delete(machineId);
  });
  return queued;
}

function prepareBrowser(sandbox: Machine, owner: CookieOwner | null, screen: Promise<void>): Promise<void> {
  const prepared = queueBrowserWork(sandbox.id, async () => {
    const needsLiveRestore = await restoreBrowserCookies(sandbox, owner);
    // chrome is drawn on the screen, so it is the one half that has to wait
    await screen;
    await ensureBrowser(sandbox);
    if (needsLiveRestore) await restoreBrowserCookiesLive(sandbox, owner);
  });
  // a caller that waits is told; one that walked away leaves the reason here
  void prepared.catch((cause: unknown) => {
    console.error("computer browser preparation failed", { computer: sandbox.name, cause });
  });
  return prepared;
}

/** The slice of a machine `ensureBrowser` needs, so a test can stand in for one. */
export interface BrowsableComputer {
  shell: CookieComputer["shell"];
}

/**
 * A desktop with nothing on it is a desktop the model has to open a browser on
 * before it can do anything, so every wake leaves chrome running on it.
 *
 * The image ships chromium rather than google chrome, so the first boot installs
 * chrome from google's own deb; the disk is the org's own and outlives the stop,
 * so later wakes only relaunch the window that the stop took down with the rest
 * of the machine. Both halves are idempotent, and the launch has to be detached
 * from the shell that starts it, or the command's exit takes chrome with it.
 * Chrome runs as root here, which it refuses to do without `--no-sandbox`; the
 * machine is a single-tenant vm whose only user is the org's own agent.
 */
export async function ensureBrowser(sandbox: BrowsableComputer): Promise<void> {
  if ((process.env.PUFFLE_SANDBOX_BROWSER ?? "chrome") === "none") return;
  // a stop kills chrome mid-flight, which the next launch reads as a crash and
  // greets with a restore bubble over the page, so that greeting is suppressed
  const flags = BROWSER_CHROME_FLAGS;
  const script = [
    desktopAppearanceCommand(DESKTOP_DISPLAY),
    // google publishes chrome as a debian amd64 package and nothing else, so an
    // image that is neither says so once in the log instead of downloading a
    // package it cannot install on every wake for the life of the machine
    `if ! command -v ${CHROME_BINARY} >/dev/null 2>&1; then`,
    `  if command -v apt-get >/dev/null 2>&1 && [ "$(dpkg --print-architecture 2>/dev/null)" = "amd64" ]; then`,
    `    curl -fsSL -o ${CHROME_DEB_PATH} ${CHROME_DEB_URL} &&`,
    `    ${rootCommand(`DEBIAN_FRONTEND=noninteractive apt-get install -y ${CHROME_DEB_PATH}`)} >>${BROWSER_LOG} 2>&1;`,
    "  else",
    `    echo "no browser: google chrome needs a debian amd64 image" >>${BROWSER_LOG};`,
    "  fi",
    "fi",
    `command -v ${CHROME_BINARY} >/dev/null 2>&1 || exit 0`,
    ownedDirectoryCommand(BROWSER_PROFILE),
    // closing chrome's window at sleep is what flushes its profile, and the
    // image has no window manager client to do it with
    `if ! command -v ${WINDOW_TOOL} >/dev/null 2>&1; then`,
    `  ${rootCommand("DEBIAN_FRONTEND=noninteractive apt-get update")} >>${BROWSER_LOG} 2>&1;`,
    `  ${rootCommand(`DEBIAN_FRONTEND=noninteractive apt-get install -y ${WINDOW_TOOL}`)} >>${BROWSER_LOG} 2>&1;`,
    "fi",
    // retained desktops created before the Harness cutover can have Chrome open
    // without CDP. Close that window cleanly before relaunching the dedicated
    // automation profile rather than pretending the old process is attachable.
    `if pgrep -f ${CHROME_PROCESS} >/dev/null 2>&1 && ! curl -fsS http://127.0.0.1:${BROWSER_CDP_PORT}/json/version >/dev/null 2>&1; then`,
    `  DISPLAY=${DESKTOP_DISPLAY} ${WINDOW_TOOL} -c "Google Chrome" >>${BROWSER_LOG} 2>&1 || true`,
    `  for _ in $(seq ${CLOSE_WAIT_SECONDS}); do`,
    `    pgrep -f ${CHROME_PROCESS} >/dev/null 2>&1 || break`,
    "    sleep 1",
    "  done",
    "fi",
    `if ! pgrep -f ${CHROME_PROCESS} >/dev/null 2>&1; then`,
    `  DISPLAY=${DESKTOP_DISPLAY} setsid ${CHROME_BINARY} ${flags} about:blank >>${BROWSER_LOG} 2>&1 </dev/null &`,
    // a detached launch returns long before the window is drawn, and a caller
    // that screenshots the desktop next would see it empty, so wait for it
    `  for _ in $(seq ${WINDOW_WAIT_SECONDS}); do`,
    `    DISPLAY=${DESKTOP_DISPLAY} xwininfo -root -tree 2>/dev/null | grep -q "Google Chrome" && break`,
    "    sleep 1",
    "  done",
    `  for _ in $(seq ${WINDOW_WAIT_SECONDS}); do`,
    `    curl -fsS http://127.0.0.1:${BROWSER_CDP_PORT}/json/version >/dev/null 2>&1 && break`,
    "    sleep 1",
    "  done",
    "fi"
  ].join("\n");
  // Eve and the console can wake the same VM concurrently. Serialize the whole
  // install and launch on the VM so neither overwrites the other's package.
  // --close keeps detached Chrome from inheriting and retaining the lock.
  const lockedScript = [
    `flock --close --wait ${BROWSER_LOCK_WAIT_SECONDS} /tmp/puffle-browser-start.lock sh <<'PUFFLE_BROWSER_START'`,
    script,
    "PUFFLE_BROWSER_START"
  ].join("\n");
  // a desktop that came up without a browser is worth less than a turn, so a
  // failure here (no egress to google's deb, an image without curl) leaves the
  // log behind in the sandbox rather than being thrown into the caller's turn
  try {
    const result = await sandbox.shell.executeCommand(
      lockedScript,
      undefined,
      undefined,
      BROWSER_LOCK_WAIT_SECONDS + BROWSER_TIMEOUT_SECONDS
    );
    if (result.exitCode !== 0) browserEvent("vm.chrome_prepare_failed", { exit_code: result.exitCode });
  } catch (cause) {
    browserSwallowed("vm.chrome_prepare", undefined)(cause);
    return;
  }
}

/** Which screen the person asked the pane for: chrome, or the desktop under it. */
export type ScreenRequest = "browser" | "desktop";

/** The newest arrangement asked of each machine, so an older queued one can stand down. */
const latestScreenTicket = new Map<string, number>();
let screenTickets = 0;

/**
 * Arranges the desktop for the screen the person pressed.
 *
 * "browser" puts chrome in front, launching it first: a desktop that has been up
 * a while can have chrome closed or buried, and the person asked for a browser.
 * "desktop" minimizes every window, because chrome opens maximized and would
 * otherwise cover the desktop they asked to see. Either joins the machine's
 * browser queue, so it lands after any login restore or launch already on its
 * way, and a failure leaves the screen as it was rather than failing the pane.
 */
export async function showScreen(sandbox: BrowsableComputer & { readonly id?: string }, screen: ScreenRequest): Promise<void> {
  const display = `DISPLAY=${DESKTOP_DISPLAY} ${WINDOW_TOOL}`;
  const browser = (process.env.PUFFLE_SANDBOX_BROWSER ?? "chrome") !== "none";
  if (screen === "browser" && !browser) return;
  const ticket = ++screenTickets;
  if (sandbox.id !== undefined) latestScreenTicket.set(sandbox.id, ticket);
  await queueBrowserWork(sandbox.id, async () => {
    // Someone switching back and forth queues one arrangement per press. Only
    // the last one is what they want to see; the rest would flash past.
    if (sandbox.id !== undefined && latestScreenTicket.get(sandbox.id) !== ticket) return;
    if (screen === "browser") await ensureBrowser(sandbox);
    const arrange = screen === "browser"
      ? [
          `${display} -k off >>${BROWSER_LOG} 2>&1 || true`,
          `${display} -a "Google Chrome" >>${BROWSER_LOG} 2>&1 || true`,
          `${display} -r "Google Chrome" -b add,maximized_vert,maximized_horz >>${BROWSER_LOG} 2>&1 || true`
        ]
      : [desktopAppearanceCommand(DESKTOP_DISPLAY), `${display} -k on >>${BROWSER_LOG} 2>&1 || true`];
    try {
      await sandbox.shell.executeCommand(arrange.join("\n"), undefined, undefined, BROWSER_TIMEOUT_SECONDS);
    } catch {
      return;
    }
  }).catch(() => undefined).finally(() => {
    if (sandbox.id !== undefined && latestScreenTicket.get(sandbox.id) === ticket) latestScreenTicket.delete(sandbox.id);
  });
}

function readNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} must be a number, got ${raw}`);
  return value;
}

function readPositiveNumber(name: string, fallback: number): number {
  const value = readNumber(name, fallback);
  if (value <= 0) throw new Error(`${name} must be greater than zero for session computers`);
  return value;
}

export function computerResources(): ComputerResources {
  return {
    cpu: readNumber("PUFFLE_SANDBOX_CPU", DEFAULT_CPU),
    memoryGb: readNumber("PUFFLE_SANDBOX_MEMORY_GB", DEFAULT_MEMORY_GB),
    diskGb: readNumber("PUFFLE_SANDBOX_DISK_GB", DEFAULT_DISK_GB)
  };
}

/**
 * What idle should do to an organization-wide computer: sleep it once the paid
 * period is quiet, move a stopped disk into cold storage at the same boundary,
 * and never delete it.
 */
export function idlePolicy(): MachineIdlePolicy {
  return {
    idleMinutes: computerIdleMinutes(),
    archiveMinutes: readNumber("PUFFLE_SANDBOX_ARCHIVE_MINUTES", DEFAULT_ARCHIVE_MINUTES),
    deleteMinutes: NEVER,
    keepMinutes: DISABLED
  };
}

/**
 * Session computers sleep at the end of the paid period (a pause where the
 * machine can pause) and are kept for `PUFFLE_SANDBOX_DELETE_MINUTES` after
 * their chat last used them, then deleted, so the next use is a clean machine.
 *
 * The keep window is the only deletion: Daytona's own auto-delete counts only
 * stopped time and would never see a paused machine, so it is turned off.
 */
export function sessionIdlePolicy(): MachineIdlePolicy {
  return {
    idleMinutes: computerIdleMinutes(),
    archiveMinutes: DISABLED,
    deleteMinutes: NEVER,
    keepMinutes: readPositiveNumber("PUFFLE_SANDBOX_DELETE_MINUTES", DEFAULT_KEEP_MINUTES)
  };
}

/**
 * Applies the idle policy on every attach, not only at create, so changing the
 * configured intervals takes effect on computers that already exist. What order
 * a provider will accept those writes in is the provider's problem.
 */
async function applyIdlePolicy(sandbox: Machine): Promise<void> {
  await sandbox.setIdlePolicy(idlePolicy());
}

async function applySessionIdlePolicy(sandbox: Machine): Promise<void> {
  await sandbox.setIdlePolicy(sessionIdlePolicy());
}

/**
 * Asks chrome to close, and waits for it to be gone.
 *
 * Chrome keeps the last half minute of a session in memory: cookies and the
 * rest of the profile are committed to disk on a lazy timer, so a machine that
 * stops seconds after a login comes back without it. A signal does not help,
 * because chrome treats one as a fast shutdown and skips the flush; closing the
 * window is the shutdown that writes the profile out, and it takes about two
 * seconds. A computer with no browser, or no window manager client to close it
 * with, has nothing to flush and falls through.
 */
export async function closeBrowser(sandbox: BrowsableComputer): Promise<void> {
  if ((process.env.PUFFLE_SANDBOX_BROWSER ?? "chrome") === "none") return;
  const script = [
    `pgrep -f ${CHROME_PROCESS} >/dev/null 2>&1 || exit 0`,
    `command -v ${WINDOW_TOOL} >/dev/null 2>&1 || exit 0`,
    `DISPLAY=${DESKTOP_DISPLAY} ${WINDOW_TOOL} -c "Google Chrome" >>${BROWSER_LOG} 2>&1`,
    `for _ in $(seq ${CLOSE_WAIT_SECONDS}); do`,
    `  pgrep -f ${CHROME_PROCESS} >/dev/null 2>&1 || break`,
    "  sleep 1",
    "done"
  ].join("\n");
  // the machine still has to go to sleep, so a browser that will not close (a
  // modal dialog, a wedged renderer) costs its last writes rather than the stop
  try {
    await sandbox.shell.executeCommand(script, undefined, undefined, CLOSE_TIMEOUT_SECONDS);
  } catch {
    return;
  }
}

/** What sleeping a computer needs from it, so a stand-in can be slept too. */
export interface SleepableComputer {
  readonly image?: string;
  /** Present on a real computer, and what a store of its logins is remembered by. */
  readonly id?: string;
  /** Real machines can reconcile provider idle transitions before stopping. */
  readonly state?: Machine["state"];
  refresh?(): Promise<void>;
  stop(): Promise<void>;
  /** Present on a real computer; a machine without it can only stop. */
  canPause?(): Promise<boolean>;
  pause?(): Promise<void>;
  /** Present on a real computer, and how its browser is asked to close. */
  shell?: BrowsableComputer["shell"];
  /** Present on a real computer, and how its logins reach the person's disk. */
  files?: CookieComputer["files"];
}

/** How a computer went to sleep: paused with its memory, or stopped with its disk alone. */
export type ComputerSleep = "paused" | "stopped";

const ASLEEP_STATES: ReadonlySet<Machine["state"] | undefined> = new Set(["stopped", "archived", "paused"]);
const FALLING_ASLEEP_STATES: ReadonlySet<Machine["state"] | undefined> = new Set(["stopping", "archiving", "pausing"]);

/**
 * A cached machine may already be asleep, or still finishing its idle stop or
 * pause. Answers how it is sleeping, or null while it is awake.
 */
async function computerAlreadyAsleep(sandbox: SleepableComputer): Promise<ComputerSleep | null> {
  if (sandbox.refresh === undefined) return null;
  try {
    await sandbox.refresh();
  } catch {
    // An unavailable lookup cannot confirm shutdown, but the stop may work.
    return null;
  }
  const deadline = Date.now() + TRANSITION_TIMEOUT_MS;
  while (FALLING_ASLEEP_STATES.has(sandbox.state)) {
    if (Date.now() >= deadline) {
      throw new Error(`sandbox ${sandbox.id ?? "computer"} is still ${sandbox.state} after ${TRANSITION_TIMEOUT_MS / 1000}s`);
    }
    await new Promise((resolve) => setTimeout(resolve, TRANSITION_POLL_MS));
    await sandbox.refresh();
  }
  if (!ASLEEP_STATES.has(sandbox.state)) return null;
  return sandbox.state === "paused" ? "paused" : "stopped";
}

/**
 * Puts a machine to sleep the cheapest way that keeps it.
 *
 * A machine that can pause is paused: its memory is kept, so the browser stays
 * open on the pages it had and a dev server or a container is still running
 * when the chat comes back, for the same disk-only price as a stop. Chrome is
 * left open for the same reason, and its logins are still copied out first,
 * because the machine is deleted eventually and the person's store is not.
 *
 * A machine that cannot pause is stopped, which loses everything in memory, so
 * chrome is closed first to write its profile out.
 */
async function sleepMachine(sandbox: SleepableComputer, owner: CookieOwner | null): Promise<ComputerSleep> {
  const already = await computerAlreadyAsleep(sandbox);
  if (already !== null) return already;
  try {
    const pausable = sandbox.pause !== undefined && await (sandbox.canPause?.() ?? Promise.resolve(false));
    if (pausable) {
      await keepBrowserCookies(sandbox, owner);
      await sandbox.pause!();
      return "paused";
    }
    if (sandbox.shell !== undefined) await closeBrowser({ shell: sandbox.shell });
    await keepBrowserCookies(sandbox, owner);
    await sandbox.stop();
    return "stopped";
  } catch (cause) {
    // The provider can idle the machine between refresh and sleep. Only a
    // confirmed asleep state makes that failure safe to treat as success.
    const asleep = await computerAlreadyAsleep(sandbox).catch(() => null);
    if (asleep !== null) return asleep;
    throw cause;
  }
}

/**
 * Copies the logins of a computer that is about to stop onto its person's disk.
 *
 * Runs after the browser has closed, so the profile on disk is the whole
 * session, and before the stop, because the machine is deleted eventually and
 * the disk is not.
 */
async function keepBrowserCookies(sandbox: SleepableComputer, owner: CookieOwner | null): Promise<void> {
  if (sandbox.files === undefined || sandbox.shell === undefined) return;
  const files = sandbox.files;
  const shell = sandbox.shell;
  await queueBrowserWork(sandbox.id, () => saveBrowserCookies({ files, shell }, owner));
}

/**
 * Stores a running session computer's logins for the person who owns it.
 *
 * Called when a turn lets go of the computer rather than when something stops
 * it, because the thing that stops it is usually the provider's idle timer,
 * hours after this process ended. The browser stays open: the person may still
 * be watching the desktop, and chrome commits its cookies on its own timer, so
 * the last half minute of a chat can arrive with the next turn instead.
 */
export async function keepSessionBrowserCookies(
  sandbox: SleepableComputer,
  identity: SessionComputerIdentity
): Promise<void> {
  if (sandbox.files === undefined || sandbox.shell === undefined) return;
  const files = sandbox.files;
  const shell = sandbox.shell;
  await queueBrowserWork(sandbox.id, () =>
    keepBrowserCookiesFresh(
      { files, shell },
      { orgId: identity.orgId, sessionId: identity.sessionId },
      sandbox.id ?? identity.machineKey
    )
  );
}

/**
 * Session-computer history lives beside the session's tenant data. Provider
 * lifecycle callbacks run outside a request scope, so they establish that
 * verified tenant scope explicitly and leave history best-effort.
 */
export async function recordSessionComputerEvent(
  orgId: string,
  sessionId: string,
  event: { readonly kind: "created" | "woke" | "slept" | "action" | "deleted"; readonly detail?: string }
): Promise<void> {
  try {
    await withTenantBillingScope(orgId, () => recordComputerEvent(orgId, { ...event, sessionId }));
  } catch {
    return;
  }
}

/**
 * Puts a computer to sleep the way this deployment's idle policy would.
 *
 * The last turn letting go of a computer is the same event as the idle timer
 * firing, so it has to end in the same state: paused where the machine can
 * pause, stopped otherwise, with its disk intact either way.
 */
export async function sleepComputer(sandbox: SleepableComputer, scope?: string): Promise<void> {
  // an organization-wide computer has no one person, so it carries no logins
  const slept = await sleepMachine(sandbox, null);
  if (scope !== undefined) await recordComputerEvent(scope, { kind: "slept", detail: slept });
}

export async function stopSessionCloudBrowser(orgId: string, sessionId: string, options: { force?: boolean } = {}): Promise<void> {
  if (!cloudBrowserConfigured()) return;
  await withTenantBillingScope(orgId, () => stopCloudBrowser(orgId, sessionId, undefined, undefined, { onlyIfIdle: !options.force }))
    .catch(() => undefined);
}

export async function sleepSessionComputer(
  sandbox: SleepableComputer,
  orgId?: string,
  sessionId?: string,
  options: { browser?: "stop" | "if-idle" | "keep" } = {}
): Promise<void> {
  if (orgId !== undefined && sessionId !== undefined && options.browser !== "keep") {
    await stopSessionCloudBrowser(orgId, sessionId, { force: options.browser === "stop" });
  }
  const slept = await sleepMachine(
    sandbox,
    orgId !== undefined && sessionId !== undefined ? { orgId, sessionId } : null
  );
  if (orgId !== undefined && sessionId !== undefined) {
    await recordSessionComputerEvent(orgId, sessionId, { kind: "slept", detail: slept });
  }
}

/** The provider slice a permanent deletion needs, so a stand-in can drive it. */
export interface DeletableComputer {
  delete(): Promise<void>;
}

/**
 * Removes one computer and its disk for good. A sandbox the provider no longer
 * has is already gone, so a missing machine is a completed deletion rather than
 * a failure, and the next attach under this identity builds a clean one.
 */
export async function deleteComputer(
  sandbox: DeletableComputer,
  orgId?: string,
  sessionId?: string
): Promise<void> {
  if (orgId !== undefined && sessionId !== undefined) {
    await stopSessionCloudBrowser(orgId, sessionId, { force: true });
  }
  await deleteUnrecoverable(sandbox, async () => {
    if (orgId === undefined) return;
    if (sessionId === undefined) {
      await recordComputerEvent(orgId, { kind: "deleted", detail: "requested" });
      return;
    }
    await recordSessionComputerEvent(orgId, sessionId, { kind: "deleted", detail: "requested" });
  });
}

async function deleteUnrecoverable(
  sandbox: DeletableComputer,
  recordDeleted: () => Promise<void>
): Promise<void> {
  try {
    await sandbox.delete();
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }
  await recordDeleted();
}

/**
 * The scope's one computer, awake, with a desktop running and its idle policy
 * applied. Creates it only when no computer of that name exists, so a turn, a
 * console pane, and a computer-use tool call all land on the same machine.
 *
 * With `options.sandboxId` the sandbox is recovered by its saved id after a
 * restart. We still verify its name and `puffle.scope` label, so a stale or
 * hand-edited id cannot point a customer at somebody else's computer. Without
 * an id we look up by deterministic name and verify the label on any existing
 * resource, which protects against provider drift or a wrongly labelled sandbox.
 */
export async function attachVerified(
  scope: string,
  options?: { readonly sandboxId?: string }
): Promise<Machine> {
  if (!computerAllowed(scope)) {
    throw new Error(`${scope} is not allowed a computer: add it to PUFFLE_COMPUTER_ORGS`);
  }
  const provider = computeProvider();
  const name = sandboxNameForScope(scope);
  const desktop = process.env.PUFFLE_SANDBOX_DESKTOP !== "0";

  if (options?.sandboxId !== undefined && options.sandboxId.length > 0) {
    let recovered: Machine | undefined;
    try {
      recovered = await provider.machines.find(options.sandboxId);
    } catch (error) {
      if (!provider.isNotFound(error)) throw error;
      // The saved id is only a hint. Fall through to the deterministic name.
    }
    if (recovered !== undefined) {
      verifySandboxOwnership(recovered, scope, options.sandboxId);
      const asleep = recovered.state !== "started";
      try {
        await ensureStarted(recovered);
      } catch (error) {
        if (!(error instanceof UnrecoverableSandboxError)) throw error;
        await deleteUnrecoverable(recovered, () =>
          recordComputerEvent(scope, { kind: "deleted", detail: "unrecoverable" })
        );
        recovered = undefined;
      }
      if (recovered !== undefined) {
        if (desktop) await ensureDesktop(recovered);
        await applyIdlePolicy(recovered);
        if (asleep) await recordComputerEvent(scope, { kind: "woke", detail: "started" });
        return recovered;
      }
    }
  }

  try {
    const existing = await provider.machines.find(name);
    verifySandboxOwnership(existing, scope);
    const asleep = existing.state !== "started";
    try {
      await ensureStarted(existing);
    } catch (error) {
      if (!(error instanceof UnrecoverableSandboxError)) throw error;
      await deleteUnrecoverable(existing, () =>
        recordComputerEvent(scope, { kind: "deleted", detail: "unrecoverable" })
      );
    }
    if (existing.state === "started") {
      if (desktop) await ensureDesktop(existing);
      await applyIdlePolicy(existing);
      if (asleep) await recordComputerEvent(scope, { kind: "woke", detail: "started" });
      return existing;
    }
  } catch (error) {
    if (!provider.isNotFound(error)) throw error;
  }

  const spec = machineSpec(name, { "puffle.scope": scope }, idlePolicy());
  let created: Machine;
  try {
    created = await provider.machines.create(spec);
  } catch (error) {
    throw provider.describeCreateFailure(error, spec);
  }
  if (desktop) await ensureDesktop(created);
  await recordComputerEvent(scope, { kind: "created", detail: createdDetail(spec.image) });
  return created;
}

/**
 * The create call for one machine of this deployment's shape: its snapshot when
 * there is one, and otherwise the base image plus the configured size, since a
 * snapshot already fixes cpu, memory and disk. No disk is mounted: a file meant
 * to outlast the chat is saved to a drive.
 */
function machineSpec(name: string, labels: Record<string, string>, idle: MachineIdlePolicy): MachineSpec {
  const image = computerSnapshot();
  return {
    name,
    labels,
    image,
    resources: image === null ? computerResources() : null,
    disks: [],
    idle,
    createTimeoutSeconds: CREATE_TIMEOUT_SECONDS
  };
}

/** What a computer was made from, for the operator reading its event log. */
function createdDetail(image: string | null): string {
  return image === null ? "container" : `from snapshot ${image}`;
}

/**
 * Attaches exactly one verified session computer. Versioned identity labels are
 * evidence only: an existing resource is accepted only after every label, the
 * deterministic name, and an optional recovered id agree with the identity.
 */
export async function attachSessionComputer(
  identity: SessionComputerIdentity,
  options?: { readonly sandboxId?: string; readonly browser?: BrowserWait; readonly isolated?: boolean; readonly desktop?: boolean }
): Promise<Machine> {
  if (!computerAllowed(identity.orgId)) {
    throw new Error(`${identity.orgId} is not allowed a computer: add it to PUFFLE_COMPUTER_ORGS`);
  }
  const provider = computeProvider();
  const name = sandboxNameForIdentity(identity);
  const desktop = options?.desktop !== false && options?.isolated !== true && process.env.PUFFLE_SANDBOX_DESKTOP !== "0";

  if (options?.sandboxId !== undefined && options.sandboxId.length > 0 && !expiredSandboxIds.has(options.sandboxId)) {
    const sandboxId = options.sandboxId;
    let recovered: Machine;
    try {
      recovered = await traceComputerStep(
        "lookup",
        identity,
        () => provider.machines.find(sandboxId),
        COMPUTER_LOOKUP_TIMEOUT_MS
      );
    } catch (error) {
      if (!provider.isNotFound(error)) throw error;
      rememberExpiredSandbox(sandboxId);
      throw new SandboxRetentionExpiredError();
    }
    verifySessionSandboxOwnership(recovered, identity, options.sandboxId);
    identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: recovered.id });
    const asleep = recovered.state !== "started";
    try {
      await traceComputerStep(`start:${recovered.state}`, identity, () => ensureStarted(recovered));
    } catch (error) {
      if (!(error instanceof UnrecoverableSandboxError)) throw error;
      await deleteUnrecoverable(recovered, () =>
        recordSessionComputerEvent(identity.orgId, identity.sessionId, {
          kind: "deleted",
          detail: "unrecoverable"
        })
      );
      return createSessionComputer(identity, name, desktop, options?.browser);
    }
    if (desktop) {
      await traceComputerStep(
        "desktop",
        identity,
        () => ensureDesktop(recovered, cookieOwner(identity), { browser: options?.browser })
      );
    }
    await traceComputerStep("idle_policy", identity, () => applySessionIdlePolicy(recovered), COMPUTER_LOOKUP_TIMEOUT_MS);
    if (asleep) await recordSessionComputerEvent(identity.orgId, identity.sessionId, { kind: "woke", detail: "started" });
    return recovered;
  }

  try {
    const existing = await traceComputerStep(
      "lookup",
      identity,
      () => provider.machines.find(name),
      COMPUTER_LOOKUP_TIMEOUT_MS,
      (error) => provider.isNotFound(error)
    );
    verifySessionSandboxOwnership(existing, identity);
    identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: existing.id });
    const asleep = existing.state !== "started";
    try {
      await traceComputerStep(`start:${existing.state}`, identity, () => ensureStarted(existing));
    } catch (error) {
      if (!(error instanceof UnrecoverableSandboxError)) throw error;
      await deleteUnrecoverable(existing, () =>
        recordSessionComputerEvent(identity.orgId, identity.sessionId, {
          kind: "deleted",
          detail: "unrecoverable"
        })
      );
      return createSessionComputer(identity, name, desktop, options?.browser);
    }
    if (desktop) {
      await traceComputerStep(
        "desktop",
        identity,
        () => ensureDesktop(existing, cookieOwner(identity), { browser: options?.browser })
      );
    }
    await traceComputerStep("idle_policy", identity, () => applySessionIdlePolicy(existing), COMPUTER_LOOKUP_TIMEOUT_MS);
    if (asleep) await recordSessionComputerEvent(identity.orgId, identity.sessionId, { kind: "woke", detail: "started" });
    return existing;
  } catch (error) {
    if (!provider.isNotFound(error)) throw error;
  }

  return traceComputerStep(
    "create",
    identity,
    () => createSessionComputer(identity, name, desktop, options?.browser)
  );
}

/**
 * Brings a machine this process is already holding back up.
 *
 * Daytona stops an idle machine underneath the handle we kept, and the handle
 * goes on minting viewer urls and taking commands for a machine that is not
 * running, so anything reusing one asks the provider what the machine is doing
 * before driving it. A stop also takes the desktop down with everything else,
 * and a started machine can still be without one, so the screen is checked
 * separately from the machine.
 */
export async function ensureSessionComputerAwake(
  sandbox: Machine,
  identity: SessionComputerIdentity,
  options?: { readonly browser?: BrowserWait; readonly desktop?: boolean }
): Promise<void> {
  await traceComputerStep("refresh", identity, () => sandbox.refresh(), COMPUTER_LOOKUP_TIMEOUT_MS);
  const asleep = sandbox.state !== "started";
  if (asleep) await traceComputerStep(`start:${sandbox.state}`, identity, () => ensureStarted(sandbox));
  const desktop = options?.desktop !== false && process.env.PUFFLE_SANDBOX_DESKTOP !== "0" ? sandbox.desktop : null;
  const screenDown =
    desktop !== null &&
    !(await traceComputerStep(
      "desktop_status",
      identity,
      () => desktop.running(),
      COMPUTER_LOOKUP_TIMEOUT_MS
    ));
  if (screenDown) {
    await traceComputerStep(
      "desktop",
      identity,
      () => ensureDesktop(sandbox, cookieOwner(identity), { browser: options?.browser })
    );
  }
  if (!asleep) return;
  await traceComputerStep("idle_policy", identity, () => applySessionIdlePolicy(sandbox), COMPUTER_LOOKUP_TIMEOUT_MS);
  await recordSessionComputerEvent(identity.orgId, identity.sessionId, { kind: "woke", detail: "started" });
}

/** Whose logins this session's computer carries, for the store to resolve. */
function cookieOwner(identity: SessionComputerIdentity): CookieOwner {
  return { orgId: identity.orgId, sessionId: identity.sessionId };
}

async function createSessionComputer(
  identity: SessionComputerIdentity,
  name: string,
  desktop: boolean,
  browser?: BrowserWait
): Promise<Machine> {
  const provider = computeProvider();
  const spec = machineSpec(name, sessionComputerLabels(identity), sessionIdlePolicy());
  let created: Machine;
  let createdByThisCall = false;
  try {
    created = await provider.machines.create(spec);
    createdByThisCall = true;
  } catch (error) {
    if (!provider.isNameConflict(error)) throw provider.describeCreateFailure(error, spec);
    try {
      created = await provider.machines.find(name);
    } catch (lookupError) {
      if (provider.isNotFound(lookupError)) throw provider.describeCreateFailure(error, spec);
      throw lookupError;
    }
  }
  verifySessionSandboxOwnership(created, identity);
  identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: created.id });
  const asleep = created.state !== "started";
  await timeComputerStartup("puffle", "compute.ensure_started", () => ensureStarted(created));
  if (desktop) await ensureDesktop(created, cookieOwner(identity), { browser });
  await timeComputerStartup("puffle", "idle_policy.apply", () => applySessionIdlePolicy(created));
  if (createdByThisCall) {
    await recordSessionComputerEvent(identity.orgId, identity.sessionId, {
      kind: "created",
      detail: createdDetail(spec.image)
    });
  } else if (asleep) {
    await recordSessionComputerEvent(identity.orgId, identity.sessionId, { kind: "woke", detail: "started" });
  }
  return created;
}

/** Backward-compatible alias that finds an org's computer by name. */
export async function attachComputer(scope: string): Promise<Machine> {
  return attachVerified(scope);
}

/**
 * The org's computer, ready to act on. Used by anything that drives the machine
 * rather than describes it.
 */
export async function computerSandbox(orgId: string): Promise<Machine> {
  return await attachVerified(orgId);
}

/**
 * Describes the org's computer, and wakes it only when asked to.
 *
 * Reading is deliberately passive: the console asks on every load, and a wake
 * bills compute, so opening the app must not start a machine nobody asked for.
 * The pane's own "wake" button is the intent, and it passes `wake`.
 */
export async function computerView(orgId: string, options?: { readonly wake?: boolean }): Promise<ComputerView> {
  if (!computerEnabled(orgId)) return { state: "disabled", name: null, url: null, expiresAt: null };
  const provider = computeProvider();
  const name = sandboxNameForScope(orgId);
  if (options?.wake !== true) {
    let sandbox: Machine;
    try {
      sandbox = await provider.machines.find(name);
    } catch (error) {
      if (provider.isNotFound(error)) return { state: "absent", name, url: null, expiresAt: null };
      throw error;
    }
    if (sandbox.state !== "started") return { state: "asleep", name, url: null, expiresAt: null };
  }
  const ready = await attachVerified(orgId);
  return readyComputerView(ready, name);
}

/**
 * Makes the signed, short-lived console view for a computer that is already
 * awake. A provider with no desktop has no screen to show, and says so rather
 * than handing the console a url that shows nothing.
 */
export async function readyComputerView(sandbox: Machine, name: string): Promise<ComputerView> {
  if (sandbox.desktop === null) return { state: "asleep", name, url: null, expiresAt: null };
  const url = await sandbox.desktop.viewerUrl(DESKTOP_PORT, DESKTOP_URL_TTL_SECONDS);
  return {
    state: "ready",
    name,
    url,
    expiresAt: new Date(Date.now() + DESKTOP_URL_TTL_SECONDS * 1000).toISOString()
  };
}

/**
 * The remote browser's own live view, offered beside the machine's desktop so
 * the pane can switch between the two. The url is fetched from the provider
 * on demand, and it stays out of memory and the model.
 */
export async function sessionCloudBrowserView(identity: SessionComputerIdentity, engaged = false): Promise<CloudBrowserScreen | null> {
  if (!cloudBrowserEnabled()) return null;
  try {
    return await withTenantBillingScope(identity.orgId, async () => {
      const live = await cloudBrowserLiveView(identity.orgId, identity.sessionId, engaged);
      if (live !== null) return live;
      /* The browser is gone but its provider recording outlives it: the pane
         shows the replay in the same slot the live page occupied, or learns
         that one is still processing so it keeps asking instead of ending. */
      const probe = await cloudBrowserRecordingView(identity.orgId, identity.sessionId);
      if (probe === "pending") return { url: null, expiresAt: null, recordingPending: true };
      return probe === null ? null : { url: null, expiresAt: null, recording: probe };
    });
  } catch (cause) {
    return browserSwallowed("cloud.session_view", null, { orgId: identity.orgId, sessionId: identity.sessionId })(cause);
  }
}

/** Adds the remote browser's live page to a machine view when this session has one. */
async function attachBrowserScreen(identity: SessionComputerIdentity, view: ComputerView, engaged = false): Promise<ComputerView> {
  const browser = await sessionCloudBrowserView(identity, engaged);
  return browser === null ? view : { ...view, browser };
}

/**
 * Arranges the screen of a session computer that is already running with its
 * desktop up, and describes it. Rearranging windows is not a wake, so it bills
 * nothing; a machine that is not up answers null and the caller wakes it.
 * With `defer`, the view is answered at once and the arranging handed over.
 */
export async function arrangeRunningSessionComputer(
  identity: SessionComputerIdentity,
  show: ScreenRequest,
  defer?: (work: Promise<void>) => void,
  engaged = false
): Promise<ComputerView | null> {
  if (!computerEnabled(identity.orgId)) return null;
  const name = sandboxNameForIdentity(identity);
  const provider = computeProvider();
  let sandbox: Machine;
  try {
    sandbox = await provider.machines.find(name);
  } catch (error) {
    if (provider.isNotFound(error)) return null;
    throw error;
  }
  verifySessionSandboxOwnership(sandbox, identity);
  identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: sandbox.id });
  if (sandbox.state !== "started" || sandbox.desktop === null || !(await sandbox.desktop.running())) return null;
  const arranging = showScreen(sandbox, show);
  if (defer === undefined) await arranging;
  else defer(arranging);
  return attachBrowserScreen(identity, await readyComputerView(sandbox, name), engaged);
}

/** Describes exactly one verified session computer without falling back to an org machine. */
export async function sessionComputerView(
  identity: SessionComputerIdentity,
  options?: { readonly wake?: boolean; readonly beforeView?: () => Promise<void>; readonly engaged?: boolean }
): Promise<ComputerView> {
  if (!computerEnabled(identity.orgId)) return { state: "disabled", name: null, url: null, expiresAt: null };
  const engaged = options?.engaged === true;
  const name = sandboxNameForIdentity(identity);
  if (options?.wake === true) {
    const view = await readyComputerView(await attachSessionComputer(identity), name);
    return attachBrowserScreen(identity, view, engaged);
  }
  const provider = computeProvider();
  let sandbox: Machine;
  try {
    sandbox = await provider.machines.find(name);
  } catch (error) {
    if (provider.isNotFound(error)) {
      const absent: ComputerView = { state: "absent", name, url: null, expiresAt: null };
      return attachBrowserScreen(identity, absent, engaged);
    }
    throw error;
  }
  verifySessionSandboxOwnership(sandbox, identity);
  identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: sandbox.id });
  if (sandbox.state !== "started") {
    return attachBrowserScreen(identity, { state: "asleep", name, url: null, expiresAt: null }, engaged);
  }
  await options?.beforeView?.();
  return attachBrowserScreen(identity, await readyComputerView(sandbox, name), engaged);
}
