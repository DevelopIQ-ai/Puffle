import { sessionComputerCutoverActive, sessionComputerOwner } from "@puffle/memory";
import type { ComputeMeterAuthorization } from "./compute-meter.ts";
import { computeMeter } from "./edition.ts";
import {
  arrangeRunningSessionComputer,
  attachSessionComputer,
  computerAllowed,
  ensureSessionComputerAwake,
  keepSessionBrowserCookies,
  readyComputerView,
  sandboxNameForIdentity,
  sessionCloudBrowserView,
  sessionComputerAdmissionEnabled,
  sessionComputerView,
  showScreen,
  sleepSessionComputer,
  stopSessionCloudBrowser,
  type BrowserWait,
  type ScreenRequest,
  type ComputerView
} from "./computer.ts";
import { holdComputer, releaseComputer, type ComputeBillingPolicy } from "./compute-backend.ts";
import type { SessionComputerIdentity } from "./sandbox-scope.ts";
import { identifyComputerStartup, timeComputerStartup, withComputerStartupDiagnostics } from "./computer-startup-diagnostics.ts";
import { withTenantBillingScope } from "./tenant-billing.ts";
import { computeHeartbeatMilliseconds, computeIdleMilliseconds } from "./computer-idle.ts";


type DirectComputer = Awaited<ReturnType<typeof attachSessionComputer>>;
interface DirectComputerOptions {
  readonly browser?: BrowserWait;
  readonly isolated?: boolean;
  readonly desktop?: boolean;
}
interface DirectAttachment {
  readonly options: DirectComputerOptions;
  readonly promise: Promise<void>;
}
interface DirectLease {
  computer?: DirectComputer;
  isolated?: boolean;
  attachment?: DirectAttachment;
  authorized: boolean;
  computerHolder: symbol;
  holders: number;
  heartbeat: ReturnType<typeof setInterval>;
  idleClose?: ReturnType<typeof setTimeout>;
  closing?: Promise<void>;
  closeBoundary?: Date;
  idleShutdown?: boolean;
  closeRetry?: ReturnType<typeof setTimeout>;
  lastTouchAt?: number;
}

const directLeases = new Map<string, DirectLease>();
const directLeaseQueues = new Map<string, Promise<void>>();

export class SessionComputerAdmissionError extends Error {
  constructor() {
    super("session computers are not activated until keyed billing is migrated");
    this.name = "SessionComputerAdmissionError";
  }
}

export class SessionComputerOwnershipError extends Error {
  constructor() {
    super("the verified session computer owner changed");
    this.name = "SessionComputerOwnershipError";
  }
}

/**
 * Re-read both durable fences immediately before a provider or billing action.
 * The session-owner generation changes when a workspace moves, and an
 * environment flag alone is not an authorization to use a tenant's VMs.
 */
export async function assertSessionComputerAdmission(identity: SessionComputerIdentity): Promise<void> {
  return timeComputerStartup("puffle", "admission.read", async () => {
    if (!sessionComputerAdmissionEnabled()) throw new SessionComputerAdmissionError();
    const owner = await sessionComputerOwner(identity.sessionId);
    if (owner === null || owner.tenantId !== identity.orgId || owner.generation !== identity.ownerGeneration) {
      throw new SessionComputerOwnershipError();
    }
    const active = await withTenantBillingScope(identity.orgId, sessionComputerCutoverActive);
    if (!active) throw new SessionComputerAdmissionError();
  });
}

async function exclusiveDirectLease<T>(identity: SessionComputerIdentity, work: () => Promise<T>): Promise<T> {
  const key = identity.machineKey;
  const previous = directLeaseQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => current);
  directLeaseQueues.set(key, queued);
  await timeComputerStartup("puffle", "lease.queue", () => previous);
  try {
    return await work();
  } finally {
    release();
    if (directLeaseQueues.get(key) === queued) directLeaseQueues.delete(key);
  }
}

export function resolveComputePolicy(orgId: string, options?: { fresh?: boolean }): Promise<ComputeBillingPolicy> {
  return computeMeter.resolvePolicy(orgId, options);
}

function synchronizeCompute(identity: SessionComputerIdentity, now = new Date()): Promise<boolean> {
  return timeComputerStartup("puffle", "billing.synchronize", () => computeMeter.synchronize(identity, now));
}

function authorizeBrowserCompute(identity: SessionComputerIdentity, now: Date, authorizeCreated: boolean): Promise<ComputeMeterAuthorization> {
  return timeComputerStartup("puffle", "billing.synchronize", () => computeMeter.authorizeBrowser(identity, now, authorizeCreated));
}

async function usedElsewhere(identity: SessionComputerIdentity, lease: DirectLease): Promise<boolean> {
  if (lease.lastTouchAt === undefined) return false;
  const activity = await computeMeter.lastActivity(identity).catch(() => null);
  return activity !== null && activity.getTime() > lease.lastTouchAt;
}

async function closeDirectLease(identity: SessionComputerIdentity, lease: DirectLease, boundary = new Date(), idle = false): Promise<void> {
  if (lease.closing !== undefined) return lease.closing;
  lease.closeBoundary ??= boundary;
  const attaching = lease.attachment !== undefined;
  lease.closing = (async () => {
    clearInterval(lease.heartbeat);
    if (lease.idleClose !== undefined) clearTimeout(lease.idleClose);
    if (lease.closeRetry !== undefined) clearTimeout(lease.closeRetry);
    // Closing is published before waiting. Attachment can finish its fenced
    // state transition without the lease queue waiting on its own finalizer.
    await lease.attachment?.promise.catch(() => undefined);
    // Decided after the attachment settles: a startup that produced a computer
    // is stopped like any other on a funding failure, while one that produced
    // none leaves the session's shared cloud browser alone.
    const idleShutdown = lease.idleShutdown ??= idle || attaching && lease.computer === undefined;
    const lastHolder = releaseComputer(identity.machineKey, lease.computerHolder);
    if (lastHolder && idleShutdown && await usedElsewhere(identity, lease)) {
    } else if (lastHolder) {
      try {
        if (lease.computer === undefined) {
          if (!idleShutdown) await stopSessionCloudBrowser(identity.orgId, identity.sessionId);
        } else await sleepSessionComputer(lease.computer, identity.orgId, identity.sessionId, { browser: idleShutdown ? "keep" : "if-idle" });
      } catch (cause) {
        lease.computerHolder = holdComputer(identity.machineKey);
        throw cause;
      }
      await computeMeter.close(identity, lease.closeBoundary);
    }
    await exclusiveDirectLease(identity, async () => {
      if (directLeases.get(identity.machineKey) === lease) directLeases.delete(identity.machineKey);
    });
  })();
  try {
    await lease.closing;
  } catch (cause) {
    lease.closing = undefined;
    console.error("computer billing close failed", {
      orgId: identity.orgId,
      sessionId: identity.sessionId,
      error: cause instanceof Error ? cause.message : String(cause)
    });
    lease.closeRetry = setTimeout(() => {
      void exclusiveDirectLease(identity, async () => {
        if (directLeases.get(identity.machineKey) === lease) {
          void closeDirectLease(identity, lease, lease.closeBoundary).catch(() => undefined);
        }
      }).catch(() => undefined);
    }, computeHeartbeatMilliseconds());
    lease.closeRetry.unref();
    throw cause;
  }
}

function scheduleDirectIdleClose(identity: SessionComputerIdentity, lease: DirectLease): void {
  if (lease.idleClose !== undefined) clearTimeout(lease.idleClose);
  lease.idleClose = setTimeout(() => {
    void exclusiveDirectLease(identity, async () => {
      if (directLeases.get(identity.machineKey) === lease && lease.holders === 0) {
        void closeDirectLease(identity, lease, undefined, true).catch(() => undefined);
      }
    }).catch(() => undefined);
  }, computeIdleMilliseconds());
  lease.idleClose.unref();
}

/**
 * The cloud browser belongs to the session, not to one owner generation, so a
 * lease fenced by an owner change leaves it to the generation now using it. A
 * revoked admission or a funding failure stops it like any other close.
 */
function keepsSharedBrowser(cause: unknown): boolean {
  return cause instanceof SessionComputerOwnershipError;
}

function assertDirectLeaseCurrent(identity: SessionComputerIdentity, lease: DirectLease): void {
  if (directLeases.get(identity.machineKey) !== lease || lease.closeBoundary !== undefined) {
    throw new SessionComputerOwnershipError();
  }
}

async function prepareDirectComputer(identity: SessionComputerIdentity, lease: DirectLease, options: DirectComputerOptions): Promise<void> {
  for (;;) {
    const pending = await exclusiveDirectLease(identity, async () => {
      assertDirectLeaseCurrent(identity, lease);
      if (lease.attachment !== undefined) return lease.attachment;
      const attachment: DirectAttachment = {
        options,
        promise: (async () => {
          try {
            await assertSessionComputerAdmission(identity);
            let computer = lease.computer;
            if (computer === undefined) computer = await attachSessionComputer(identity, options);
            else if (options.isolated) {
              await computer.refresh();
              if (computer.state !== "started") await computer.start(120);
            } else await ensureSessionComputerAwake(computer, identity, options);
            await exclusiveDirectLease(identity, async () => {
              // Retain a late handle for cleanup, never for a closing caller.
              lease.computer = computer;
              assertDirectLeaseCurrent(identity, lease);
              await assertSessionComputerAdmission(identity);
            });
          } finally {
            await exclusiveDirectLease(identity, async () => {
              if (lease.attachment === attachment) lease.attachment = undefined;
            });
          }
        })()
      };
      lease.attachment = attachment;
      return attachment;
    });
    if (pending.options.desktop === options.desktop && pending.options.browser === options.browser) {
      await pending.promise;
      return;
    }
    // A preparation with other options cannot satisfy this request, and its
    // failure is not this caller's: wait for it to settle, then prepare again.
    await pending.promise.catch(() => undefined);
  }
}

async function acquireDirectLease(identity: SessionComputerIdentity, options?: DirectComputerOptions): Promise<DirectLease> {
  const acquired = await exclusiveDirectLease(identity, async () => {
    await assertSessionComputerAdmission(identity);
    const existing = directLeases.get(identity.machineKey);
    if (existing?.closeBoundary !== undefined) {
      return { closing: closeDirectLease(identity, existing, existing.closeBoundary) };
    }
    if (options !== undefined && existing?.isolated !== undefined && existing.isolated !== Boolean(options.isolated)) {
      throw new Error("computer isolation cannot change within a lease");
    }
    await withTenantBillingScope(identity.orgId, async () => undefined);
    const boundary = new Date();
    let createdPeriod: boolean;
    let extensionDenied: Error | undefined;
    try {
      if (options === undefined) {
        const authorization = await authorizeBrowserCompute(identity, boundary, existing !== undefined);
        createdPeriod = authorization.kind === "authorized" && authorization.created;
        if (authorization.kind === "extension_denied") extensionDenied = authorization.error;
      } else createdPeriod = await synchronizeCompute(identity, boundary);
    } catch (cause) {
      if (existing !== undefined && directLeases.get(identity.machineKey) === existing) {
        void closeDirectLease(identity, existing, boundary).catch(() => undefined);
      }
      throw cause;
    }
    if (existing !== undefined && existing.closing === undefined) {
      if (options === undefined && extensionDenied === undefined) assertDirectLeaseCurrent(identity, existing);
      if (existing.idleClose !== undefined) clearTimeout(existing.idleClose);
      existing.idleClose = undefined;
      existing.holders += 1;
      if (options !== undefined) existing.isolated = Boolean(options.isolated);
      else if (extensionDenied === undefined) {
        existing.lastTouchAt = Date.now();
        existing.authorized = true;
      }
      return { lease: existing, createdPeriod: false, boundary, extensionDenied };
    }

    const computerHolder = holdComputer(identity.machineKey);
    try {
      await assertSessionComputerAdmission(identity);
    } catch (cause) {
      releaseComputer(identity.machineKey, computerHolder);
      await computeMeter.close(identity);
      throw cause;
    }
    const lease = {} as DirectLease;
    Object.assign(lease, { computerHolder, holders: 1, authorized: false,
      isolated: options === undefined ? undefined : Boolean(options.isolated) });
    lease.heartbeat = setInterval(() => {
      void exclusiveDirectLease(identity, async () => {
        if (directLeases.get(identity.machineKey) !== lease || lease.closing !== undefined) return;
        if (lease.holders === 0 && await usedElsewhere(identity, lease)) return;
        const heartbeatBoundary = new Date();
        try {
          await assertSessionComputerAdmission(identity);
          await synchronizeCompute(identity, heartbeatBoundary);
          await computeMeter.touch(identity);
          lease.lastTouchAt = Date.now();
        } catch (cause) {
          void closeDirectLease(identity, lease, heartbeatBoundary, keepsSharedBrowser(cause)).catch(() => undefined);
          return;
        }
        // Work still holds the machine and is being billed, so the provider's
        // idle timer must not pause it underneath a long command.
        if (lease.holders > 0) await lease.computer?.markActive().catch(() => undefined);
      });
    }, computeHeartbeatMilliseconds());
    lease.heartbeat.unref();
    directLeases.set(identity.machineKey, lease);
    if (options === undefined && extensionDenied === undefined) {
      lease.lastTouchAt = Date.now();
      lease.authorized = true;
    }
    return { lease, createdPeriod, boundary, extensionDenied };
  });
  if (acquired.closing !== undefined) {
    await acquired.closing;
    return acquireDirectLease(identity, options);
  }
  const { lease, createdPeriod, boundary } = acquired;
  try {
    if (acquired.extensionDenied !== undefined) throw acquired.extensionDenied;
    if (options === undefined) return lease;
    if (options !== undefined) await prepareDirectComputer(identity, lease, options);
    await exclusiveDirectLease(identity, async () => {
      assertDirectLeaseCurrent(identity, lease);
      // A newly funded browser interval already records its activity and
      // authorizes the next 15 minutes. Reused intervals still need extension,
      // and desktop attachment can take time after that initial authorization.
      if (options !== undefined || !createdPeriod) {
        await computeMeter.touch(identity);
      }
      lease.lastTouchAt = Date.now();
      lease.authorized = true;
    });
    return lease;
  } catch (cause) {
    const failed = await exclusiveDirectLease(identity, async () => {
      if (directLeases.get(identity.machineKey) !== lease || lease.closeBoundary !== undefined) return {};
      lease.holders = Math.max(0, lease.holders - 1);
      if (cause instanceof SessionComputerAdmissionError || cause instanceof SessionComputerOwnershipError
          || (!lease.authorized && lease.holders === 0)) {
        // A failed Desktop startup that never produced a computer did not start the session's cloud browser.
        const idle = keepsSharedBrowser(cause) || options !== undefined && lease.computer === undefined
          && !(cause instanceof SessionComputerAdmissionError);
        return { closing: closeDirectLease(identity, lease, boundary, idle) };
      }
      if (lease.holders === 0) scheduleDirectIdleClose(identity, lease);
      return {};
    });
    if (lease.attachment === undefined) await failed.closing?.catch(() => undefined);
    else void failed.closing?.catch(() => undefined);
    throw cause;
  }
}

async function releaseDirectLease(identity: SessionComputerIdentity, lease: DirectLease, keepDesktopCookies = false): Promise<void> {
  const last = await exclusiveDirectLease(identity, async () => {
    if (directLeases.get(identity.machineKey) !== lease || lease.closing !== undefined) return false;
    lease.holders = Math.max(0, lease.holders - 1);
    if (lease.holders > 0) return false;
    scheduleDirectIdleClose(identity, lease);
    return true;
  });
  // the idle close scheduled above runs on a timer this process rarely lives to
  // see, so the logins are stored while the turn that made them is still here.
  // outside the lease lock, because reading the profile is several trips to the
  // machine and the next action on it must not wait for them
  if (last && keepDesktopCookies && !lease.isolated && lease.computer !== undefined) {
    await timeComputerStartup("puffle", "browser.cookies.persist", () => keepSessionBrowserCookies(lease.computer!, identity)).catch(() => undefined);
  }
}

/** Approves the same session compute interval without acquiring its desktop sandbox. */
export async function withBilledBrowser<T>(identity: SessionComputerIdentity, work: () => Promise<T>): Promise<T> {
  await assertSessionComputerAdmission(identity);
  if (!computerAllowed(identity.orgId)) {
    throw new Error(`${identity.orgId} is not allowed a computer: add it to PUFFLE_COMPUTER_ORGS`);
  }
  const lease = await acquireDirectLease(identity);
  try {
    await assertSessionComputerAdmission(identity);
    return await work();
  } finally {
    await releaseDirectLease(identity, lease);
  }
}

export async function withBilledComputer<T>(
  identity: SessionComputerIdentity,
  work: (computer: DirectComputer) => Promise<T>,
  options?: { readonly browser?: BrowserWait; readonly isolated?: boolean; readonly desktop?: boolean }
): Promise<T> {
  return withComputerStartupDiagnostics("attach", () => billedComputerWork(identity, work, options));
}

async function billedComputerWork<T>(
  identity: SessionComputerIdentity,
  work: (computer: DirectComputer) => Promise<T>,
  options?: { readonly browser?: BrowserWait; readonly isolated?: boolean; readonly desktop?: boolean }
): Promise<T> {
  await assertSessionComputerAdmission(identity);
  identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId });
  const lease = await timeComputerStartup("puffle", "lease.acquire", () => acquireDirectLease(identity, options ?? {}));
  identifyComputerStartup({ orgId: identity.orgId, sessionId: identity.sessionId, sandboxId: lease.computer?.id });
  try {
    await assertSessionComputerAdmission(identity);
    return await timeComputerStartup("puffle", "computer.work", () => work(lease.computer!));
  } finally {
    await timeComputerStartup("puffle", "lease.release", () => releaseDirectLease(identity, lease, options?.desktop !== false));
  }
}

/** Finish an isolated skill computer immediately instead of charging its idle window. */
export async function finishBilledSkillComputer(identity: SessionComputerIdentity): Promise<void> {
  await assertSessionComputerAdmission(identity);
  const finished = await exclusiveDirectLease(identity, async () => {
    const lease = directLeases.get(identity.machineKey);
    if (!lease || lease.holders > 0) return {};
    return { closing: closeDirectLease(identity, lease) };
  });
  await finished.closing;
}

/** This process's lease on a machine, while it is open and not on its way to closing. */
function liveDirectLease(identity: SessionComputerIdentity): DirectLease | undefined {
  const lease = directLeases.get(identity.machineKey);
  return lease === undefined || lease.computer === undefined || lease.attachment !== undefined
    || lease.closing !== undefined || lease.closeBoundary !== undefined ? undefined : lease;
}

/**
 * Keeps this process's lease on a running machine open after someone arranged
 * its screen, the way a wake would: the person is looking at it, so the idle
 * close starts over and the compute period records the activity. Answers false,
 * touching nothing, when this process holds no live lease on the machine.
 */
async function extendDirectLease(identity: SessionComputerIdentity): Promise<boolean> {
  return exclusiveDirectLease(identity, async () => {
    const lease = liveDirectLease(identity);
    if (lease === undefined) return false;
    if (lease.holders === 0) scheduleDirectIdleClose(identity, lease);
    try {
      await computeMeter.touch(identity);
      lease.lastTouchAt = Date.now();
    } catch (cause) {
      // The heartbeat touches the period again, so the arranged screen still answers.
      console.error("computer billing touch failed", {
        orgId: identity.orgId,
        sessionId: identity.sessionId,
        error: cause instanceof Error ? cause.message : String(cause)
      });
    }
    return true;
  });
}

/**
 * How a caller wants a screen arrangement handled. With `defer`, the view is
 * answered as soon as the screen is up and the arranging is handed over to run
 * on, so the person watches chrome arrive rather than waiting on a blank pane.
 */
interface ScreenArrangement {
  readonly show?: ScreenRequest;
  readonly defer?: (work: Promise<void>) => void;
}

/** Wakes one session computer inside the same keyed billing boundary as a tool action. */
export async function billedSessionComputerView(
  identity: SessionComputerIdentity,
  options?: { readonly browser?: BrowserWait; readonly engaged?: boolean } & ScreenArrangement
): Promise<ComputerView> {
  const view = await withBilledComputer(
    identity,
    async (computer) => {
      if (options?.show !== undefined) {
        const arranging = showScreen(computer, options.show);
        if (options.defer === undefined) await arranging;
        else options.defer(arranging);
      }
      return readyComputerView(computer, sandboxNameForIdentity(identity));
    },
    { browser: options?.browser }
  );
  const browser = await sessionCloudBrowserView(identity, options?.engaged === true);
  return browser === null ? view : { ...view, browser };
}

/** Reads or wakes a session VM only after durable owner and cutover verification. */
export async function admittedSessionComputerView(
  identity: SessionComputerIdentity,
  options?: { readonly wake?: boolean; readonly browser?: BrowserWait; readonly engaged?: boolean } & ScreenArrangement
): Promise<ComputerView> {
  if (options?.wake === true) {
    // Arranging a machine this process already holds is not a wake, so it is
    // not billed as one, but it keeps that lease from idling out under the
    // person. Without a live lease here, nothing in this process would keep the
    // machine up while they use it, so the press takes one the way a wake does.
    if (options.show !== undefined && liveDirectLease(identity) !== undefined) {
      await assertSessionComputerAdmission(identity);
      const running = await arrangeRunningSessionComputer(identity, options.show, options.defer, options.engaged === true);
      if (running !== null && await extendDirectLease(identity)) return running;
      // The lease closed while the screen was arranged, so the wake arranges it again.
    }
    return billedSessionComputerView(identity, { browser: options.browser, show: options.show, defer: options.defer, engaged: options.engaged });
  }
  await assertSessionComputerAdmission(identity);
  return sessionComputerView(identity, { wake: false, beforeView: () => assertSessionComputerAdmission(identity), engaged: options?.engaged });
}
