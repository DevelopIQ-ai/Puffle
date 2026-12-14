/**
 * What puffle asks of a compute provider, said without naming one.
 *
 * Chat computers are Daytona machines today, and the durable disk that carries a
 * person's files and logins between chats is a Daytona volume. Neither of those
 * is a fact about puffle: a deployment on another container host wants the same
 * behaviours, so everything that outlives the provider (which machine belongs to
 * whom, when it sleeps, what runs on it, whose disk it mounts, how logins move,
 * what the console shows) is written against this file, and everything that
 * knows a provider's api lives in one adapter beside it.
 *
 * The rule for this file: no provider's vocabulary, no provider's error types,
 * no provider's state names. `compute-daytona.ts` is the only place allowed to
 * import a provider sdk, and a second provider is a second adapter beside it.
 */
import { daytonaComputeProvider } from "./compute-daytona.ts";

/** A disk that is not part of any machine and outlives every one of them. */
export interface DurableDisk {
  readonly id: string;
  /**
   * `pending` while the provider is still building it, and a machine cannot be
   * created around it yet. Absent when the provider has no such notion.
   */
  readonly state?: "ready" | "pending";
}

/** A disk to attach to a machine as it is created, at a path inside it. */
export interface DurableDiskMount {
  readonly diskId: string;
  readonly mountPath: string;
}

/**
 * Disks that already exist. Computers no longer mount a person's disk and
 * nothing creates one, so this only finds a disk by name, for moving the files
 * still on it (see `workspace-volume.ts`).
 */
export interface DurableDiskStore {
  /** The disk of that name, or `null` when there is none. Never creates one. */
  find(name: string): Promise<DurableDisk | null>;
}

/**
 * A failed machine the provider will not bring back, so the only way forward is
 * to replace it. Providers raise this from `recover`, and nothing above the
 * adapter has to read a provider's error message to find out.
 */
export class MachineNotRecoverableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MachineNotRecoverableError";
  }
}

/**
 * Where a machine is in its lifecycle, in terms every provider can answer in.
 *
 * The transitional names matter: a turn often arrives while the idle timer is
 * still stopping or pausing the machine, and a provider refuses a lifecycle call
 * mid-transition, so the caller has to be able to see that and wait.
 */
export type MachineState =
  | "starting"
  | "started"
  | "stopping"
  | "stopped"
  | "pausing"
  | "paused"
  | "resuming"
  | "archiving"
  | "archived"
  | "failed"
  | "unknown";

/**
 * What idle should do to one machine, in minutes, as the provider will do it
 * rather than as the runtime would have to.
 *
 * `0` turns one off, and a negative delete means never.
 */
export interface MachineIdlePolicy {
  /**
   * Quiet minutes before the machine sleeps: a pause where the machine can
   * pause, which keeps its memory, and a stop where it cannot.
   */
  readonly idleMinutes: number;
  readonly archiveMinutes: number;
  /** Minutes a continuously stopped machine is kept. A paused one never counts. */
  readonly deleteMinutes: number;
  /**
   * Minutes after its last attach that a machine is kept in any state, paused
   * included, and then deleted. Every attach starts the count over. `0` keeps
   * it until something else deletes it.
   */
  readonly keepMinutes: number;
}

export interface ComputeResources {
  readonly cpu: number;
  readonly memoryGb: number;
  readonly diskGb: number;
}

export interface CommandResult {
  readonly exitCode: number;
  /** Whatever the command wrote to its combined output. */
  readonly result: string;
  /**
   * The same output under its stream, for a provider that separates them. A
   * caller that needs stdout alone (parsing a screenshot path out of a command
   * that also logs) reads this and falls back to `result`.
   */
  readonly artifacts?: { readonly stdout?: string };
}

/**
 * Running commands on a machine.
 *
 * One-shot commands answer with their exit code and output. A long command that
 * has to be streamed and killed instead runs inside its own named shell session,
 * so two commands on one machine cannot interleave in a shared shell.
 */
export interface MachineShell {
  executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeoutSeconds?: number
  ): Promise<CommandResult>;
  openSession(sessionId: string): Promise<void>;
  /** Starts a command in the background and answers with its id. */
  startCommand(sessionId: string, command: string): Promise<string>;
  /** `null` while it is still running. */
  commandExitCode(sessionId: string, commandId: string): Promise<number | null>;
  streamCommand(
    sessionId: string,
    commandId: string,
    onStdout: (chunk: string) => void,
    onStderr: (chunk: string) => void
  ): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
}

export interface MachineFiles {
  uploadFile(bytes: Buffer, path: string, timeoutSeconds?: number): Promise<void>;
  downloadFile(path: string, timeoutSeconds?: number): Promise<Buffer>;
  getFileDetails(path: string): Promise<{ readonly size: number }>;
  createFolder(path: string, mode: string): Promise<void>;
  deleteFile(path: string, recursive?: boolean): Promise<void>;
}

export type ScrollDirection = "up" | "down";
export type MouseButton = "left" | "right";

/**
 * A screen on the machine, driven the way a person would drive it.
 *
 * A desktop is ordinary linux software (an x server, a window manager, a vnc
 * bridge), but whether the provider supervises it or the image has to carry it
 * is the provider's business, so a provider that offers none reports `null`
 * rather than a desktop that answers nothing.
 */
export interface MachineDesktop {
  /** Whether the desktop is up. Starting one is idempotent, so a wake just asks. */
  running(): Promise<boolean>;
  start(): Promise<void>;
  /** Base64 jpeg of the whole screen, cursor included. */
  screenshotJpeg(quality: number): Promise<string>;
  /** Current active display rectangles in desktop pixel coordinates. */
  displayBounds(): Promise<readonly { x: number; y: number; width: number; height: number }[]>;
  click(x: number, y: number, button: MouseButton, double: boolean): Promise<void>;
  move(x: number, y: number): Promise<void>;
  drag(fromX: number, fromY: number, toX: number, toY: number): Promise<void>;
  scroll(x: number, y: number, direction: ScrollDirection, amount: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  pressHotkey(combination: string): Promise<void>;
  windowTitles(): Promise<readonly (string | undefined)[]>;
  /** A short-lived url a browser can watch the screen through. */
  viewerUrl(port: number, ttlSeconds: number): Promise<string>;
}

/**
 * What one machine may reach on the network. A ceiling rather than a request:
 * the runtime narrows overlapping turns down to one of these before asking.
 */
export type MachineNetworkPolicy =
  | "allow-all"
  | "deny-all"
  | { readonly allowDomains: readonly string[] };

/** One machine, and everything puffle does to it. */
export interface Machine {
  /** Temporary port-scoped access, revocable without exposing machine-wide credentials. */
  openPort?(port: number, ttlSeconds: number): Promise<{ url: string; close(): Promise<void> }>;
  readonly id: string;
  readonly name: string;
  /** The named image or snapshot it was built from, when it was built from one. */
  readonly image?: string;
  readonly state: MachineState;
  /** `false` when a failed machine cannot be recovered and has to be replaced. */
  readonly recoverable?: boolean;
  readonly failureReason?: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly shell: MachineShell;
  readonly files: MachineFiles;
  readonly desktop: MachineDesktop | null;
  /** The directory the machine's own user owns, where relative paths resolve. */
  homeDirectory(): Promise<string | undefined>;
  /** Re-reads the provider's record, which is how a transition is observed. */
  refresh(): Promise<void>;
  start(timeoutSeconds?: number): Promise<void>;
  stop(): Promise<void>;
  /**
   * Whether this machine can pause: freeze with its memory, open windows and
   * running processes kept, billed for disk alone. A machine that cannot only
   * stops, which keeps the disk and loses everything running.
   */
  canPause(): Promise<boolean>;
  /** Freezes the machine. `start` resumes it where it was. */
  pause(): Promise<void>;
  /** Tells the provider the machine is in use, so its idle timer starts over. */
  markActive(): Promise<void>;
  recover(): Promise<void>;
  /** The machine and its own disk, gone. Not the same as stopping it. */
  delete(): Promise<void>;
  waitUntilStarted(): Promise<void>;
  waitUntilStopped(): Promise<void>;
  setIdlePolicy(policy: MachineIdlePolicy): Promise<void>;
  setNetworkPolicy(policy: MachineNetworkPolicy): Promise<void>;
}

export interface MachineSpec {
  readonly name: string;
  readonly labels: Record<string, string>;
  /** A named image or snapshot, or `null` for this deployment's default base image. */
  readonly image: string | null;
  /** Only meaningful without a named image, which already fixes the size. */
  readonly resources: ComputeResources | null;
  readonly disks: readonly DurableDiskMount[];
  readonly idle: MachineIdlePolicy;
  readonly createTimeoutSeconds: number;
}

export interface MachineStore {
  /** The machine of that name or id. Absent is a provider not-found error. */
  find(nameOrId: string): Promise<Machine>;
  create(spec: MachineSpec): Promise<Machine>;
}

export interface ComputeProvider {
  readonly name: string;
  readonly machines: MachineStore;
  /** Where a person's durable disk comes from. */
  readonly disks: DurableDiskStore;
  /** Whether the provider is saying the thing asked for does not exist. */
  isNotFound(error: unknown): boolean;
  /** Whether the provider is saying that name is already taken. */
  isNameConflict(error: unknown): boolean;
  /**
   * Turns a refused create into an error that says what an operator can do about
   * it, because a quota is an operational fact and not a bug in the caller.
   */
  describeCreateFailure(error: unknown, spec: Pick<MachineSpec, "image" | "resources">): Error;
}

/**
 * The provider this deployment runs on. Daytona is the implementation, and a
 * second one is a second adapter named here rather than a change anywhere above.
 */
export function computeProvider(): ComputeProvider {
  return daytonaComputeProvider();
}
