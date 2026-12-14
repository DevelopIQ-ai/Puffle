import { Daytona, DaytonaNotFoundError, type Sandbox, type VolumeMount } from "@daytonaio/sdk";
import { noteComputerStreamOutput, timedDaytonaMethods } from "./computer-startup-diagnostics.ts";
import {
  MachineNotRecoverableError,
  type CommandResult,
  type ComputeProvider,
  type DurableDisk,
  type DurableDiskMount,
  type DurableDiskStore,
  type Machine,
  type MachineDesktop,
  type MachineFiles,
  type MachineIdlePolicy,
  type MachineNetworkPolicy,
  type MachineShell,
  type MachineSpec,
  type MachineState,
  type MachineStore,
  type MouseButton,
  type ScrollDirection
} from "./compute-provider.ts";

/**
 * The Daytona adapter: the one file in the repository that knows this provider's
 * api, its state names, its error types and its volume semantics.
 *
 * Everything above it (`computer.ts`, `compute-backend.ts`, the cookie and
 * recording helpers, the console views) is written against `compute-provider.ts`
 * and never sees a Daytona type, so a second provider is a second file beside
 * this one rather than a change to any of them.
 */
const READY_STATE = "ready";
const DISABLED = 0;
/** Daytona's classes that keep memory across a pause. A container only stops. */
const PAUSABLE_CLASSES = new Set(["linux-vm", "windows"]);
/** A paused 16 GiB machine writes its memory out, which takes longer than the SDK's one-minute default. */
const PAUSE_TIMEOUT_SECONDS = 180;
/** The keep deadline is moved forward once less than this share of the window is left. */
const KEEP_REFRESH_FRACTION = 0.9;
/** Daytona's plain sandbox image, for a deployment with no snapshot of its own. */
const DEFAULT_IMAGE = "daytonaio/sandbox:0.9.0";
/** The directory Daytona's own image gives its unprivileged user. */
const DEFAULT_ROOT = "/home/daytona";

let cached: Daytona | null = null;

export function daytonaClient(): Daytona {
  if (cached === null) {
    cached = new Daytona({
      apiKey: process.env.DAYTONA_API_KEY,
      apiUrl: process.env.DAYTONA_API_URL,
      target: process.env.DAYTONA_TARGET
    });
  }
  return cached;
}

export function daytonaComputeProvider(): ComputeProvider {
  return {
    name: "daytona",
    machines: daytonaMachineStore(),
    disks: daytonaDiskStore(),
    isNotFound: daytonaIsNotFound,
    isNameConflict: daytonaIsNameConflict,
    describeCreateFailure: daytonaCreateFailure
  };
}

function daytonaMachineStore(): MachineStore {
  return timedDaytonaMethods("machines", {
    async find(nameOrId: string): Promise<Machine> {
      return daytonaMachine(await daytonaClient().get(nameOrId));
    },
    async create(spec: MachineSpec): Promise<Machine> {
      const shared = {
        name: spec.name,
        labels: spec.labels,
        ...(spec.disks.length === 0 ? {} : { volumes: daytonaVolumeMounts(spec.disks) }),
        // A machine is created to stop when idle whatever its class, because
        // Daytona refuses an auto-pause on a class that cannot pause and the
        // snapshot's class is not known yet. The attach that follows applies the
        // idle policy, which turns a pausable machine over to auto-pause.
        autoStopInterval: spec.idle.idleMinutes,
        autoDeleteInterval: spec.idle.deleteMinutes,
        autoArchiveInterval: spec.idle.archiveMinutes,
        ...(spec.idle.keepMinutes > 0 ? { ttlMinutes: spec.idle.keepMinutes } : {})
      };
      const options = { timeout: spec.createTimeoutSeconds };
      // a snapshot already fixes cpu, memory and disk, so resources beside one
      // would be a second, conflicting answer to the same question
      const created = spec.image !== null
        ? await daytonaClient().create({ ...shared, snapshot: spec.image }, options)
        : await daytonaClient().create(
            {
              ...shared,
              image: process.env.PUFFLE_SANDBOX_IMAGE ?? DEFAULT_IMAGE,
              resources: {
                cpu: spec.resources?.cpu,
                memory: spec.resources?.memoryGb,
                disk: spec.resources?.diskGb
              }
            },
            options
          );
      return daytonaMachine(created);
    }
  });
}

/**
 * A Daytona volume is object storage behind a filesystem, and only a
 * container-class machine mounts one: a linux vm accepts the volume in its create
 * call, reports it attached on the record, and the path does not exist inside the
 * guest. Verified against real machines of both classes. Chats run on linux vms
 * and mount no disk; this only finds a retired one, so its files can be moved
 * into drives by a machine that mounts it for that purpose.
 */
function daytonaDiskStore(): DurableDiskStore {
  return timedDaytonaMethods("disks", {
    async find(name: string): Promise<DurableDisk | null> {
      let volume: Awaited<ReturnType<Daytona["volume"]["get"]>>;
      try {
        volume = await daytonaClient().volume.get(name, false);
      } catch (error) {
        if (daytonaIsNotFound(error)) return null;
        throw error;
      }
      if (volume.state === undefined) return { id: volume.id };
      return { id: volume.id, state: volume.state === READY_STATE ? "ready" : "pending" };
    }
  });
}

/** The create-call shape Daytona wants for the disks a machine starts with. */
export function daytonaVolumeMounts(mounts: readonly DurableDiskMount[]): VolumeMount[] {
  return mounts.map((mount) => ({ volumeId: mount.diskId, mountPath: mount.mountPath }));
}

export function daytonaIsNotFound(error: unknown): boolean {
  if (error instanceof DaytonaNotFoundError) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("404") || message.includes("not found") || message.includes("no such file");
}

export function daytonaIsNameConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("409") || message.includes("already exists") || message.includes("name conflict");
}

/**
 * Puffle's per-machine disk is the number Daytona caps per organization, and the
 * cap is the thing we are asking them to raise. A rejected create is therefore an
 * operational fact worth stating plainly rather than a bug in the caller.
 */
function daytonaCreateFailure(
  error: unknown,
  spec: Pick<MachineSpec, "image" | "resources">
): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (/disk|quota|limit/i.test(detail)) {
    if (spec.resources === null) {
      return new Error(
        `daytona rejected a sandbox from snapshot ${spec.image ?? ""}: ${detail}. ` +
          `the snapshot carries the cpu, memory and disk, so rebuild it smaller with ` +
          `scripts/ensure-computer-snapshot.mjs or have daytona raise the per-sandbox ceiling.`
      );
    }
    return new Error(
      `daytona rejected a ${spec.resources.cpu} vCPU / ${spec.resources.memoryGb} GiB / ` +
        `${spec.resources.diskGb} GiB sandbox: ${detail}. ` +
        `the organization's per-sandbox ceiling is the binding constraint; lower PUFFLE_SANDBOX_DISK_GB or have daytona raise it.`
    );
  }
  return error instanceof Error ? error : new Error(detail);
}

/**
 * Daytona's states, in the vocabulary the runtime reasons in.
 *
 * Everything that is on its way up is `starting`, because the only thing a
 * caller does with those is wait. `destroyed` and `destroying` are deliberately
 * `unknown` rather than `failed`: recovering a machine that is being removed is
 * not a thing to try.
 */
export function daytonaMachineState(state: string | undefined): MachineState {
  switch (state) {
    case "started":
      return "started";
    case "stopped":
      return "stopped";
    case "stopping":
      return "stopping";
    case "paused":
      return "paused";
    case "pausing":
      return "pausing";
    case "resuming":
      return "resuming";
    case "archiving":
      return "archiving";
    case "archived":
      return "archived";
    case "error":
    case "build_failed":
      return "failed";
    case "starting":
    case "creating":
    case "restoring":
    case "resizing":
    case "pending_build":
    case "building_snapshot":
    case "pulling_snapshot":
      return "starting";
    default:
      return "unknown";
  }
}

function daytonaShell(sandbox: Sandbox): MachineShell {
  return timedDaytonaMethods("shell", {
    async executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeoutSeconds?: number
    ): Promise<CommandResult> {
      return sandbox.process.executeCommand(command, cwd, env, timeoutSeconds);
    },
    async openSession(sessionId: string): Promise<void> {
      await sandbox.process.createSession(sessionId);
    },
    async startCommand(sessionId: string, command: string): Promise<string> {
      const started = await sandbox.process.executeSessionCommand(sessionId, { command, runAsync: true });
      return started.cmdId ?? "";
    },
    async commandExitCode(sessionId: string, commandId: string): Promise<number | null> {
      const command = await sandbox.process.getSessionCommand(sessionId, commandId);
      return command.exitCode ?? null;
    },
    async streamCommand(
      sessionId: string,
      commandId: string,
      onStdout: (chunk: string) => void,
      onStderr: (chunk: string) => void
    ): Promise<void> {
      const started = performance.now();
      let stdoutSeen = false, stderrSeen = false;
      const stdout = (chunk: string) => {
        if (!stdoutSeen && chunk.length > 0) {
          stdoutSeen = true;
          noteComputerStreamOutput("stdout", performance.now() - started);
        }
        onStdout(chunk);
      };
      const stderr = (chunk: string) => {
        if (!stderrSeen && chunk.length > 0) {
          stderrSeen = true;
          noteComputerStreamOutput("stderr", performance.now() - started);
        }
        onStderr(chunk);
      };
      let completedOutput: { stdout: string; stderr: string } | undefined;
      try {
        const command = await sandbox.process.getSessionCommand(sessionId, commandId);
        if (typeof command.exitCode === "number") {
          const logs = await sandbox.process.getSessionCommandLogs(sessionId, commandId);
          completedOutput = { stdout: logs.stdout ?? "", stderr: logs.stderr ?? "" };
        }
      } catch {
        // A failed snapshot falls back to following logs, never rerunning the command.
      }
      if (completedOutput !== undefined) {
        stdout(completedOutput.stdout);
        stderr(completedOutput.stderr);
        return;
      }
      await sandbox.process.getSessionCommandLogs(sessionId, commandId, stdout, stderr);
    },
    async closeSession(sessionId: string): Promise<void> {
      await sandbox.process.deleteSession(sessionId);
    }
  });
}

function daytonaFiles(sandbox: Sandbox): MachineFiles {
  return timedDaytonaMethods("files", {
    async uploadFile(bytes: Buffer, path: string, timeoutSeconds?: number): Promise<void> {
      await sandbox.fs.uploadFile(bytes, path, timeoutSeconds);
    },
    async downloadFile(path: string, timeoutSeconds?: number): Promise<Buffer> {
      return sandbox.fs.downloadFile(path, timeoutSeconds);
    },
    async getFileDetails(path: string): Promise<{ readonly size: number }> {
      const details = await sandbox.fs.getFileDetails(path);
      return { size: details.size };
    },
    async createFolder(path: string, mode: string): Promise<void> {
      await sandbox.fs.createFolder(path, mode);
    },
    async deleteFile(path: string, recursive?: boolean): Promise<void> {
      await sandbox.fs.deleteFile(path, recursive);
    }
  });
}

/**
 * Daytona supervises the desktop itself, which is why this deployment's image
 * carries no x server or vnc bridge of its own. A provider without that would
 * bake the same open-source stack into its image and report a desktop here
 * driven over it, or report none.
 */
function daytonaDesktop(sandbox: Sandbox): MachineDesktop {
  const use = sandbox.computerUse;
  return timedDaytonaMethods("desktop", {
    async running(): Promise<boolean> {
      const status = await use.getStatus().catch(() => null);
      return status?.status === "active";
    },
    async start(): Promise<void> {
      await daytonaStartDesktop(use);
    },
    async screenshotJpeg(quality: number): Promise<string> {
      const shot = await use.screenshot.takeCompressed({ format: "jpeg", quality, showCursor: true });
      if (shot.screenshot === undefined) throw new Error("the computer returned no screenshot");
      return shot.screenshot;
    },
    async displayBounds() {
      const { displays } = await use.display.getInfo();
      return (displays ?? []).flatMap(({ x, y, width, height, isActive }) =>
        isActive !== false && Number.isSafeInteger(x) && Number.isSafeInteger(y)
          && Number.isSafeInteger(width) && width! > 0 && Number.isSafeInteger(height) && height! > 0
          ? [{ x: x!, y: y!, width: width!, height: height! }] : []);
    },
    async click(x: number, y: number, button: MouseButton, double: boolean): Promise<void> {
      await use.mouse.click(x, y, button, double);
    },
    async move(x: number, y: number): Promise<void> {
      await use.mouse.move(x, y);
    },
    async drag(fromX: number, fromY: number, toX: number, toY: number): Promise<void> {
      await use.mouse.drag(fromX, fromY, toX, toY);
    },
    async scroll(x: number, y: number, direction: ScrollDirection, amount: number): Promise<void> {
      await use.mouse.scroll(x, y, direction, amount);
    },
    async typeText(text: string): Promise<void> {
      await use.keyboard.type(text);
    },
    async pressKey(key: string): Promise<void> {
      await use.keyboard.press(key);
    },
    async pressHotkey(combination: string): Promise<void> {
      await use.keyboard.hotkey(combination);
    },
    async windowTitles(): Promise<readonly (string | undefined)[]> {
      const windows = await use.display.getWindows();
      return (windows.windows ?? []).map((window) => window.title);
    },
    async viewerUrl(port: number, ttlSeconds: number): Promise<string> {
      const signed = await sandbox.getSignedPreviewUrl(port, ttlSeconds);
      return signed.url;
    }
  });
}

/** How long the desktop plugin is given to finish loading after a machine boots. */
const DESKTOP_READY_ATTEMPTS = 30;
const DESKTOP_READY_INTERVAL_MS = 2_000;

/**
 * Starts the desktop, waiting while Daytona's computer-use plugin is still
 * loading: a linux vm that has just booted or resumed answers 503 until the
 * plugin is up, and a first screen or browser call must not fail on that. Any
 * other refusal is thrown at once. The snapshot verifier waits the same way
 * (`scripts/verify-browser-harness-snapshot.mjs`).
 */
export async function daytonaStartDesktop(
  use: { start(): Promise<unknown> },
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await use.start();
      return;
    } catch (error) {
      const status = (error as { statusCode?: unknown } | null)?.statusCode;
      const message = error instanceof Error ? error.message : String(error);
      const loading = status === 503 || /still loading/iu.test(message);
      if (!loading || attempt >= DESKTOP_READY_ATTEMPTS) throw error;
      await wait(DESKTOP_READY_INTERVAL_MS);
    }
  }
}

/** One Daytona sandbox, in the neutral vocabulary. */
export function daytonaMachine(sandbox: Sandbox): Machine {
  const shell = daytonaShell(sandbox);
  const files = daytonaFiles(sandbox);
  const desktop = daytonaDesktop(sandbox);
  return timedDaytonaMethods("machine", {
    get id() {
      return sandbox.id;
    },
    get name() {
      return sandbox.name;
    },
    get image() {
      return sandbox.snapshot;
    },
    get state() {
      return daytonaMachineState(sandbox.state);
    },
    get recoverable() {
      return sandbox.recoverable;
    },
    get failureReason() {
      return sandbox.errorReason;
    },
    get labels() {
      return sandbox.labels ?? {};
    },
    shell,
    files,
    desktop,
    async openPort(port: number, ttlSeconds: number) {
      const signed = await sandbox.getSignedPreviewUrl(port, ttlSeconds);
      return { url: signed.url, close: () => sandbox.expireSignedPreviewUrl(port, signed.token) };
    },
    async homeDirectory(): Promise<string | undefined> {
      return (await sandbox.getUserRootDir()) ?? DEFAULT_ROOT;
    },
    async refresh(): Promise<void> {
      await sandbox.refreshData();
    },
    async start(timeoutSeconds?: number): Promise<void> {
      await sandbox.start(timeoutSeconds);
    },
    async stop(): Promise<void> {
      await sandbox.stop();
    },
    async canPause(): Promise<boolean> {
      return daytonaCanPause(sandbox);
    },
    async pause(): Promise<void> {
      await sandbox.pause(PAUSE_TIMEOUT_SECONDS);
    },
    async markActive(): Promise<void> {
      await sandbox.refreshActivity();
    },
    async recover(): Promise<void> {
      try {
        await sandbox.recover();
      } catch (error) {
        if (error instanceof Error && /not in a recoverable state/i.test(error.message)) {
          throw new MachineNotRecoverableError(error.message);
        }
        throw error;
      }
    },
    async delete(): Promise<void> {
      await sandbox.delete();
    },
    async waitUntilStarted(): Promise<void> {
      await sandbox.waitUntilStarted();
    },
    async waitUntilStopped(): Promise<void> {
      await sandbox.waitUntilStopped();
    },
    setIdlePolicy: async (policy: MachineIdlePolicy): Promise<void> => {
      await daytonaApplyIdlePolicy(sandbox, policy, await daytonaCanPause(sandbox));
    },
    setNetworkPolicy: async (policy: MachineNetworkPolicy): Promise<void> => {
      await sandbox.updateNetworkSettings(daytonaNetworkSettings(policy));
    }
  });
}

/**
 * Whether a sandbox can pause, which is a property of its class, which is a
 * property of the snapshot it was created from.
 *
 * Daytona's sandbox record carries no class the SDK passes on, but its snapshot
 * does, and a snapshot's class never changes, so one lookup per snapshot name is
 * kept for the life of the process. A sandbox built from a plain image is a
 * container. A snapshot that cannot be read answers no, and is asked again next
 * time: stopping a machine that could have paused loses its open windows, while
 * pausing one that cannot is refused outright.
 */
const pausableSnapshots = new Map<string, boolean>();

export async function daytonaCanPause(sandbox: Pick<Sandbox, "snapshot">): Promise<boolean> {
  const snapshot = sandbox.snapshot;
  if (snapshot === undefined || snapshot.length === 0) return false;
  const known = pausableSnapshots.get(snapshot);
  if (known !== undefined) return known;
  let pausable: boolean;
  try {
    const record = await daytonaClient().snapshot.get(snapshot);
    pausable = PAUSABLE_CLASSES.has(String(record.sandboxClass ?? ""));
  } catch {
    return false;
  }
  pausableSnapshots.set(snapshot, pausable);
  return pausable;
}

/** Forgets what was learned about snapshot classes, so a test can change its answer. */
export function forgetDaytonaSnapshotClasses(): void {
  pausableSnapshots.clear();
}

/**
 * Idle intervals are written on every attach rather than only at create, so a
 * changed configuration reaches machines that already exist.
 *
 * A machine that can pause is paused when idle, and one that cannot is stopped.
 * Daytona refuses a pair where both auto-stop and auto-pause are non-zero, so
 * the interval being turned off is cleared before the other is set. Auto-archive
 * belongs to containers alone and is left alone on a machine that pauses.
 *
 * The keep window is a wall-clock TTL rather than an auto-delete interval,
 * because Daytona counts auto-delete only while a machine is stopped and a
 * paused machine would never be deleted at all. A TTL is a fixed deadline, so
 * it is moved forward here; it is only rewritten once a tenth of the window has
 * passed, which keeps a busy chat from writing it on every attach.
 */
export async function daytonaApplyIdlePolicy(
  sandbox: Sandbox,
  policy: MachineIdlePolicy,
  pausable: boolean,
  now = Date.now()
): Promise<void> {
  if (pausable) {
    if (sandbox.autoStopInterval !== undefined && sandbox.autoStopInterval !== DISABLED) {
      await sandbox.setAutostopInterval(DISABLED);
    }
    if (sandbox.autoPauseInterval !== policy.idleMinutes) {
      await sandbox.setAutoPauseInterval(policy.idleMinutes);
    }
  } else {
    if (sandbox.autoPauseInterval !== undefined && sandbox.autoPauseInterval !== DISABLED) {
      await sandbox.setAutoPauseInterval(DISABLED);
    }
    if (sandbox.autoStopInterval !== policy.idleMinutes) {
      await sandbox.setAutostopInterval(policy.idleMinutes);
    }
    if (sandbox.autoArchiveInterval !== policy.archiveMinutes) {
      await sandbox.setAutoArchiveInterval(policy.archiveMinutes);
    }
  }
  if (sandbox.autoDeleteInterval !== policy.deleteMinutes) {
    await sandbox.setAutoDeleteInterval(policy.deleteMinutes);
  }
  if (policy.keepMinutes > 0 && keepWindowNeedsMoving(sandbox.autoDestroyAt, policy.keepMinutes, now)) {
    await sandbox.setTtl(policy.keepMinutes);
  }
}

/** Whether a machine's deletion deadline has fallen far enough behind its keep window to move it. */
export function keepWindowNeedsMoving(autoDestroyAt: string | undefined, keepMinutes: number, now: number): boolean {
  if (autoDestroyAt === undefined) return true;
  const deadline = Date.parse(autoDestroyAt);
  if (!Number.isFinite(deadline)) return true;
  return deadline - now < keepMinutes * 60_000 * KEEP_REFRESH_FRACTION;
}

/** Daytona's network fields for one neutral policy. */
export function daytonaNetworkSettings(policy: MachineNetworkPolicy): {
  networkBlockAll?: boolean;
  domainAllowList?: string;
} {
  if (policy === "deny-all") return { networkBlockAll: true };
  if (policy === "allow-all") return { networkBlockAll: false };
  return { networkBlockAll: false, domainAllowList: policy.allowDomains.join(",") };
}
