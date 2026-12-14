import { randomUUID } from "node:crypto";
import type {
  SandboxNetworkPolicy,
  SandboxProcess,
  SandboxSession,
  SandboxSpawnOptions
} from "eve/sandbox";
import type {
  SandboxJson,
  SandboxConnection,
  SandboxProviderImplementation,
  SandboxSessionContext
} from "eve/sandbox/provider";
import { type Machine, type MachineNetworkPolicy } from "./compute-provider.ts";
import { computeHeartbeatMilliseconds } from "./computer-idle.ts";
import { REDACTED } from "./secret-forms.ts";
import {
  environmentFileText,
  loadEnvironmentFileStep,
  NO_COMPUTER_ENVIRONMENT,
  scrubBytes,
  streamScrubber,
  writeErasesHiddenValue,
  type ComputerEnvironment
} from "./computer-env.ts";
import {
  attachSessionComputer,
  computerAllowed,
  deleteComputer,
  findOwnedComputer,
  isNotFound,
  sandboxNameForScope,
  sessionComputerAdmissionEnabled,
  SandboxOwnershipError,
  SandboxRetentionExpiredError,
  sleepComputer,
  sleepSessionComputer,
  type BrowserWait
} from "./computer.ts";

import {
  isVercelFallbackMetadata,
  sameSessionComputerIdentity,
  type ComputeBackendCreateInput,
  type ScopeMetadata,
  type ScopeResolution,
  type SessionComputerIdentity
} from "./sandbox-scope.ts";
import type { OrganizationBillingPolicy } from "@puffle/memory";
import {
  COMPUTER_LOOKUP_TIMEOUT_MS,
  COMPUTER_STEP_LOG_THRESHOLD_MS,
  ComputerStepTimeoutError,
  computerStepRecord,
  traceComputerStep,
  type ComputerStepScope
} from "./computer-attach-trace.ts";
import {
  identifyComputerStartup,
  timeComputerStartup,
  withComputerStartupDiagnostics,
  type ComputerStartupScope
} from "./computer-startup-diagnostics.ts";

export interface ComputeExtensions {
  readonly id?: string;
  setNetworkPolicy?(policy: SandboxNetworkPolicy): Promise<void>;
}

export interface ComputeBillingPolicy extends OrganizationBillingPolicy {
  /** Deployment bypasses meter usage without advancing durable organization policy. */
  readonly deploymentBypass?: true;
}

/**
 * One retained computer per verified Eve session, not one per turn.
 *
 * A Puffle computer is the same machine when the same session comes back to it:
 * the machine is named from a versioned, durable session identity and started
 * again while its keep window remains. Another session cannot
 * select that name or filesystem.
 *
 * Idle is the provider's job rather than ours: it pauses a linux vm, or stops
 * a container, after the configured quiet minutes. Session machines do not
 * archive, and the provider deletes them at the end of their keep window,
 * counted from their last attach in any state. The next attach after deletion
 * creates a clean machine.
 *
 * Nothing in this file names a provider. `compute-provider.ts` is the contract
 * and `compute-daytona.ts` is the only implementation of it today.
 *
 * Provisioning (a browser, a toolchain) runs once per computer instead of once
 * per template, because the sandbox outlives any single session. A marker file
 * carrying the provision key records that it happened; a new key reprovisions.
 */
export interface ComputeBackendOptions {
  /** Restores verified runtime identity before attachment staging or provider admission. */
  readonly initializeSession?: (session: SandboxSessionContext["session"]) => Promise<void>;
  /**
   * Resolves the durable identity that owns one computer. eve hands the
   * backend a per-session key, and Puffle turns it into a candidate versioned
   * session identity. Durable ownership verification is still required below.
   */
  readonly resolveScope: (input: ComputeBackendCreateInput) => ScopeResolution;
  /**
   * Resolves the candidate against the durable session owner before provider,
   * billing, or policy work. Returning null refuses persistent compute.
   */
  readonly resolveComputerIdentity?: (
    candidate: SessionComputerIdentity
  ) => Promise<SessionComputerIdentity | null>;
  /** Independently confirms recovered metadata against durable session ownership. */
  readonly verifyRecoveredScope?: (sessionId: string, orgId: string) => Promise<boolean>;
  /** Validates the selected tenant before billing policy is consulted. */
  readonly validateScope?: (orgId: string) => Promise<void>;
  /** Uncached current policy, resolved only after ownership and tenant validation. */
  readonly resolvePolicy?: (orgId: string) => Promise<ComputeBillingPolicy>;
  /** Runs once per computer, on its first start, before any turn uses it. */
  readonly provision?: (session: SandboxSession) => Promise<void>;
  /**
   * Puts a session's kept files back on a new computer, once per computer,
   * after provisioning. A failure is logged and retried on the next start; it
   * never stops the computer from being used.
   */
  readonly restoreFiles?: (identity: SessionComputerIdentity, session: SandboxSession) => Promise<void>;
  /**
   * The workspace variables a person put on the computer, opened for one
   * command or text read on a verified session computer. Asked again each
   * time, so a variable turned off stops reaching the next command. A rejection
   * fails that command or read rather than letting it go unscrubbed.
   */
  readonly commandEnvironment?: (identity: SessionComputerIdentity) => Promise<ComputerEnvironment>;
  /**
   * Changes with the provisioning recipe. A computer provisioned under an
   * older key is provisioned again on its next start.
   */
  readonly provisionKey?: () => string;
  /**
   * Runs the turn when the verified session cannot use a persistent computer.
   * A test organization still needs a shell, so it gets Eve's throwaway sandbox
   * instead of a provider computer. Without one, a disallowed request fails.
   */
  readonly fallback?: ComputeFallbackProvider;
  /**
   * Decides, per request, whether the fallback may run. Called with why the
   * persistent computer was refused and the trust this request resolved to
   * (live auth, recovered metadata, or none). Returning false turns the silent
   * fallback into a thrown error carrying that reason, so a verified customer
   * session never lands on a throwaway machine without anyone noticing.
   */
  readonly allowFallback?: (
    input: ComputeBackendCreateInput,
    reason: string,
    resolution: ScopeResolution
  ) => boolean;
  /** Observes a fallback only after the fallback provider created its session. */
  readonly onFallback?: (
    input: ComputeBackendCreateInput,
    reason: string,
    resolution: ScopeResolution
  ) => void | Promise<void>;
  /**
   * Finds the selected computer, starting it when it is asleep. This test seam
   * receives the opaque machine key rather than an organization identifier.
   */
  readonly attach?: (
    scope: string,
    options?: { readonly sandboxId?: string; readonly browser?: BrowserWait }
  ) => Promise<SessionComputer>;
  readonly find?: (scope: string, identity?: SessionComputerIdentity) => Promise<SessionComputer | null>;
  /** Durable workspace compute billing around the provider lifecycle. */
  readonly billing?: {
    synchronize?(orgId: string, computeKey: string, policy: ComputeBillingPolicy, now?: Date): Promise<void>;
    begin?(orgId: string, computeKey: string, billable: boolean, now?: Date): Promise<void>;
    touch(orgId: string, computeKey: string): Promise<void>;
    close(orgId: string, computeKey: string, now?: Date): Promise<void>;
    /** Whether a period is still open, so a reused computer is never left unbilled. */
    isOpen?(orgId: string, computeKey: string): Promise<boolean>;
  };
}

/**
 * The throwaway sandbox provider sessions get when the persistent computer is
 * refused. It is the provider runtime behind whichever environment hosts the
 * deployment's default sandbox, so the fallback carries eve's own template
 * preparation and session lifecycle with it.
 */
export interface ComputeFallbackProvider {
  readonly providerName: string;
  readonly implementation: SandboxProviderImplementation<
    object | undefined,
    SandboxJson,
    SandboxJson,
    ComputeExtensions
  >;
}

/**
 * What eve prepares once per authored environment before the first session
 * touches it. Ours carries the fallback provider's own prepared artifact so a
 * session refused a computer can still open the throwaway sandbox eve
 * provisioned for it.
 */
export interface ComputePreparedArtifact {
  readonly [key: string]: SandboxJson;
  readonly version: 1;
  readonly fallback: SandboxJson;
}

/** The metadata a computer session persists for its next deployment. */
export type ComputeSessionMetadata =
  | { readonly [Key in keyof ScopeMetadata]: ScopeMetadata[Key] }
  | { readonly sandboxId: string; readonly name: string; readonly scope: string };

/**
 * Durable per-session state. A computer session carries its scope metadata so
 * the next deployment can verify and reattach the same machine; a fallback
 * session carries the throwaway provider's own state untouched.
 */
export type ComputeSessionState =
  | { readonly kind: "computer"; readonly metadata: ComputeSessionMetadata }
  | { readonly kind: "fallback"; readonly state: SandboxJson };

interface ComputeLifecycle {
  onSandboxDelete(): Promise<void>;
  onSandboxStop(): Promise<void>;
  onRuntimeShutdown(): Promise<void>;
}

/** A machine plus the lifecycle the backend itself drives. */
export type SessionComputer = Pick<
  Machine,
  "id" | "image" | "shell" | "files" | "setNetworkPolicy" | "homeDirectory" | "stop" | "delete" | "state" | "refresh"
> & Partial<Pick<Machine, "canPause" | "pause" | "markActive">>;

/**
 * The slice of a machine the eve-facing session actually uses. A live `Machine`
 * satisfies it structurally, and naming it keeps the session exercisable against
 * a stand-in instead of a network.
 */
export type SessionMachine = Pick<Machine, "shell" | "files" | "setNetworkPolicy">;

/**
 * A machine that cannot say which directory its user owns gets the filesystem
 * root, which every image has. Real providers answer, so this is a floor rather
 * than a path anything is expected to land on.
 */
const DEFAULT_ROOT = "/";
const COMMAND_POLL_MS = 250;
/**
 * How often the exit code is asked for while the command's output is still
 * streaming. A process the command left running in the background can hold
 * the stream open after the command itself has exited, so the stream ending
 * cannot be the only sign the command is done.
 */
const EXIT_CHECK_WHILE_STREAMING_MS = 2_000;
/** How long an exited command's leftover output is waited for before its streams close. */
const LOG_DRAIN_MS = 2_000;
const BILLING_CLOSE_RETRY_LIMIT = 3;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A provider's session commands take a command string and nothing else, so cwd,
 * environment, and the kill token are folded into the string itself. The token
 * is an exported variable rather than an argument so `pkill -f` can find the
 * process tree without matching unrelated commands.
 */
function wrapCommand(
  command: string,
  workingDirectory: string | undefined,
  env: Record<string, string> | undefined,
  killToken: string,
  root: string,
  environmentFile?: string
): string {
  // Workspace variables come from a file the command deletes as it loads it,
  // never from this text, which the provider keeps and `ps` shows.
  const parts = [
    ...(environmentFile === undefined ? [] : [loadEnvironmentFileStep(environmentFile)]),
    `cd ${shellQuote(workingDirectory ?? root)}`,
    `export PUFFLE_KILL_TOKEN=${killToken}`
  ];
  for (const [key, value] of Object.entries(env ?? {})) parts.push(`export ${key}=${shellQuote(value)}`);
  parts.push(`bash -lc ${shellQuote(command)}`);
  return parts.join(" && ");
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    }
  });
}

async function streamToBuffer(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value !== undefined) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function decodeText(bytes: Buffer, encoding: string | undefined): string {
  const requested = encoding ?? "utf-8";
  if (requested === "utf-8" || requested === "utf8") return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return bytes.toString(requested as BufferEncoding);
}

function sliceLines(text: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) return text;
  const lines = text.split("\n");
  const from = Math.max((startLine ?? 1) - 1, 0);
  const to = endLine === undefined ? lines.length : Math.min(endLine, lines.length);
  return lines.slice(from, to).join("\n");
}

function resolvePath(root: string, path: string): string {
  if (path.startsWith("/")) return path;
  if (path === "~") return root;
  if (path.startsWith("~/")) path = path.slice(2);
  return `${root}/${path}`.replaceAll(/\/{2,}/g, "/");
}

function parentDirectory(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
}

/** Output that arrives after a stream closed belongs to a process left running; drop it. */
function enqueueOpen(controller: ReadableStreamDefaultController<Uint8Array> | null, chunk: Uint8Array): void {
  try {
    controller?.enqueue(chunk);
  } catch {
    // The stream already closed.
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Maps eve's firewall policy onto the three things a machine network policy can
 * express. Header-injecting transforms have no equivalent on any machine we can
 * ask for, and silently dropping them would leak a brokered credential into an
 * unguarded request, so they are refused.
 */
export function machineNetworkPolicy(policy: SandboxNetworkPolicy): MachineNetworkPolicy {
  if (policy === "allow-all") return "allow-all";
  if (policy === "deny-all") return "deny-all";
  const allow = policy.allow;
  const domains = Array.isArray(allow) ? allow : Object.keys(allow ?? {});
  if (!Array.isArray(allow)) {
    for (const rules of Object.values(allow ?? {})) {
      if (Array.isArray(rules) && rules.length > 0) {
        throw new Error("the compute backend cannot apply per-request transforms or forwarding rules");
      }
    }
  }
  if (domains.length === 0) return "deny-all";
  return { allowDomains: domains };
}

/**
 * Runs one command inside its own exec session so concurrent commands cannot
 * interleave in a shared shell. Starting it asynchronously gives us a process we
 * can stream from and wait on, which is what eve's `spawn` contract needs.
 */
async function spawnProcess(
  sandbox: SessionMachine,
  options: SandboxSpawnOptions,
  root: string,
  environment: ComputerEnvironment = NO_COMPUTER_ENVIRONMENT
): Promise<SandboxProcess> {
  const execSessionId = `puffle-${randomUUID()}`;
  const killToken = randomUUID();
  let environmentFile: string | undefined;
  let commandId: string;
  try {
    if (Object.keys(environment.variables).length > 0) {
      environmentFile = `${root}/.puffle-env-${randomUUID()}`.replaceAll(/\/{2,}/g, "/");
      await sandbox.files.uploadFile(Buffer.from(environmentFileText(environment.variables), "utf-8"), environmentFile);
    }
    await sandbox.shell.openSession(execSessionId);
    const command = wrapCommand(options.command, options.workingDirectory, options.env, killToken, root, environmentFile);
    commandId = await sandbox.shell.startCommand(execSessionId, command);
  } catch (error) {
    // Only a started command deletes the file itself. One that never started,
    // or an upload that may have half landed, must not leave values on disk.
    if (environmentFile !== undefined) await sandbox.files.deleteFile(environmentFile, false).catch(() => undefined);
    throw error;
  }

  let stdoutController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let stderrController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      stdoutController = controller;
    }
  });
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      stderrController = controller;
    }
  });
  const encoder = new TextEncoder();
  const stdoutText = streamScrubber(environment, (text) => enqueueOpen(stdoutController, encoder.encode(text)));
  const stderrText = streamScrubber(environment, (text) => enqueueOpen(stderrController, encoder.encode(text)));
  const logs = sandbox.shell
    .streamCommand(
      execSessionId,
      commandId,
      (chunk) => stdoutText.push(chunk),
      (chunk) => stderrText.push(chunk)
    )
    .catch(() => undefined);

  let settled = false;
  async function finish(): Promise<void> {
    if (settled) return;
    settled = true;
    // A process the command left running in the background can hold the log
    // stream open long after the command exited. Its exit code is the answer,
    // so wait only briefly for the last output.
    await timeComputerStartup("puffle", "command.log_drain", () => Promise.race([logs, delay(LOG_DRAIN_MS)]));
    stdoutText.end();
    stderrText.end();
    stdoutController?.close();
    stderrController?.close();
    // The command is over; its exec session is cleanup, not part of the answer.
    void sandbox.shell.closeSession(execSessionId).catch(() => undefined);
  }

  async function kill(): Promise<void> {
    await sandbox.shell
      .executeCommand(`pkill -f ${shellQuote(killToken)} || true`, root)
      .catch(() => undefined);
    await finish();
  }

  options.signal?.addEventListener("abort", () => void kill(), { once: true });
  // A cancel that landed while the session opened or the command started fired
  // before the listener existed, so the exit loop must notice it itself rather
  // than wait for the output of a command nobody is waiting on.
  const aborted = new Promise<void>((resolve) => {
    if (options.signal?.aborted === true) resolve();
    else options.signal?.addEventListener("abort", () => resolve(), { once: true });
  });

  /**
   * Waiting starts here rather than inside `wait`, so the output streams end
   * when the command ends no matter what the caller does. A caller that drains
   * stdout before calling `wait` is reading a finite stream, not deadlocking on
   * one that only closes once someone awaits the exit code.
   *
   * The log stream usually ends when the command does, so the exit code is
   * asked for as soon as the stream is over. A process the command left in the
   * background can hold the stream open after the command exited, so while it
   * streams the exit code is also checked every few seconds. A stream that
   * failed, or an exit code not recorded yet, falls back to polling. A cancel
   * stops the wait for the stream, as it stopped the polling before.
   */
  const exit = (async (): Promise<{ exitCode: number }> => {
    let streamEnded = false;
    void logs.then(() => { streamEnded = true; });
    for (;;) {
      if (!streamEnded && options.signal?.aborted !== true) {
        await timeComputerStartup("puffle", "command.wait_stream", () => Promise.race([logs, aborted, delay(EXIT_CHECK_WHILE_STREAMING_MS)]));
      }
      const exitCode = await sandbox.shell.commandExitCode(execSessionId, commandId);
      if (exitCode !== null) {
        await finish();
        return { exitCode };
      }
      if (options.signal?.aborted === true) {
        await kill();
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("sandbox command aborted");
      }
      if (streamEnded) await delay(COMMAND_POLL_MS);
    }
  })();
  exit.catch(() => undefined);

  return {
    stdout,
    stderr,
    async wait(): Promise<{ exitCode: number }> {
      return await exit;
    },
    kill
  };
}

async function collectCommand(process: SandboxProcess): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const [stdout, stderr, exit] = await Promise.all([
    streamToBuffer(process.stdout),
    streamToBuffer(process.stderr),
    process.wait()
  ]);
  return { exitCode: exit.exitCode, stdout: stdout.toString("utf-8"), stderr: stderr.toString("utf-8") };
}

/**
 * Builds the eve-facing session over one live machine.
 *
 * `root` is the machine user's own directory, not a fixed path: the image runs as
 * an unprivileged user, which cannot create a top-level directory, so relative
 * paths and a command's default cwd have to resolve somewhere it owns.
 */
export function buildSession(
  sandbox: SessionMachine,
  id: string,
  root: string,
  /**
   * Narrows a policy against whatever else is live on this shared machine. A
   * network policy belongs to the machine, not to a session, so a second turn on
   * the same computer must not be able to widen the first one's egress. Absent,
   * one session owns the machine and asks for what it wants.
   */
  narrow?: (policy: SandboxNetworkPolicy) => SandboxNetworkPolicy,
  /** Rechecks durable ownership before an already-created handle touches a VM. */
  beforeUse?: () => Promise<void>,
  /** The workspace variables each command gets; absent, none. */
  environment?: () => Promise<ComputerEnvironment>,
  diagnostics?: ComputerStartupScope
): SandboxSession & { readonly id: string; setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void> } {
  async function spawn(options: SandboxSpawnOptions): Promise<SandboxProcess> {
    if (options.stdin === true) throw new Error("This computer does not support streamed standard input.");
    const launch = async () => {
      await timeComputerStartup("puffle", "command.verify_owner", async () => await beforeUse?.());
      const variables = await timeComputerStartup("puffle", "command.environment", async () => await environment?.());
      return await spawnProcess(sandbox, options, root, variables);
    };
    if (diagnostics === undefined || process.env.PUFFLE_COMPUTER_STARTUP_DIAGNOSTICS === "0") return await launch();
    let resolveStarted!: (process: SandboxProcess) => void;
    let rejectStarted!: (error: unknown) => void;
    const started = new Promise<SandboxProcess>((resolve, reject) => {
      resolveStarted = resolve;
      rejectStarted = reject;
    });
    void withComputerStartupDiagnostics("command", async () => {
      identifyComputerStartup(diagnostics);
      const process = await launch();
      resolveStarted(process);
      // The handle is usable now; its diagnostic context stays open until exit.
      await process.wait();
    }).catch(rejectStarted);
    return await started;
  }

  async function download(path: string): Promise<Buffer | null> {
    await beforeUse?.();
    try {
      return await sandbox.files.downloadFile(resolvePath(root, path));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Almost every write lands in a directory that already exists, so the upload
   * goes first and the parent is only created when it fails. A parent that
   * cannot be created reports that error rather than the upload's.
   */
  async function upload(path: string, content: Buffer): Promise<void> {
    await beforeUse?.();
    // Checked only when the content carries the marker, so ordinary writes cost nothing extra.
    if (environment !== undefined && content.includes(REDACTED)) {
      const current = await download(path);
      if (writeErasesHiddenValue(await environment(), current === null ? null : new Uint8Array(current), new Uint8Array(content))) {
        throw new Error(`${path} holds the value of a workspace environment variable, which you see as ${REDACTED}. `
          + "Writing the file back would replace that value. Change only the lines you need with a command such as sed, leaving the value in place.");
      }
    }
    const target = resolvePath(root, path);
    try {
      await sandbox.files.uploadFile(content, target);
      return;
    } catch {
      // Most likely a missing parent directory; create it and try once more.
    }
    await sandbox.files.createFolder(parentDirectory(target), "755");
    await sandbox.files.uploadFile(content, target);
  }

  return {
    id,
    resolvePath: (path) => resolvePath(root, path),
    async run(options) {
      return await collectCommand(await spawn(options));
    },
    spawn,
    async readFile(options) {
      const bytes = await download(options.path);
      if (bytes === null) return null;
      // Bytes read this way can reach a model too (classify decodes them), so they are hidden as text is.
      return bytesToStream(environment === undefined ? bytes : scrubBytes(await environment(), bytes));
    },
    async readBinaryFile(options) {
      // Exact bytes: attachment copies are checked against what was written,
      // and images and delivered files go to the person, not as text to a model.
      const bytes = await download(options.path);
      return bytes === null ? null : new Uint8Array(bytes);
    },
    async readTextFile(options) {
      const bytes = await download(options.path);
      if (bytes === null) return null;
      const text = decodeText(bytes, options.encoding);
      // A value a command wrote into a file is hidden from a read as it is from
      // output. The whole file is scrubbed before lines are picked, so a range
      // inside a value spanning lines, such as a private key, is hidden too.
      const scrubbed = environment === undefined ? text : (await environment()).scrubKeepingLines(text);
      return sliceLines(scrubbed, options.startLine, options.endLine);
    },
    async writeFile(options) {
      await upload(options.path, await streamToBuffer(options.content));
    },
    async writeBinaryFile(options) {
      await upload(options.path, Buffer.from(options.content));
    },
    async writeTextFile(options) {
      await upload(options.path, Buffer.from(options.content, (options.encoding ?? "utf-8") as BufferEncoding));
    },
    async writeFiles(options) {
      for (const file of options.files) await upload(file.path, Buffer.from(file.content));
    },
    async removePath(options) {
      await beforeUse?.();
      try {
        await sandbox.files.deleteFile(resolvePath(root, options.path), options.recursive ?? false);
      } catch (error) {
        if (options.force === true && isNotFound(error)) return;
        throw error;
      }
    },
    async setNetworkPolicy(policy) {
      await beforeUse?.();
      const wanted = narrow === undefined ? policy : narrow(policy);
      await sandbox.setNetworkPolicy(machineNetworkPolicy(wanted));
    }
  };
}

export async function restoreFilesOnce(session: SandboxSession, options: ComputeBackendOptions, identity: SessionComputerIdentity | undefined): Promise<void> {
  if (options.restoreFiles === undefined || identity === undefined) return;
  const marker = ".puffle/files-restored";
  // Retry older home-only and current-session-only restores once. Existing
  // workspace files stay untouched while verified earlier baselines return.
  const version = "workspace-v2";
  try {
    if (await session.readTextFile({ path: marker }) === version) return;
    await options.restoreFiles(identity, session);
    await session.writeTextFile({ path: marker, content: version });
  } catch (error) {
    console.warn("[sandbox] kept files could not be restored to a new computer", error instanceof Error ? error.name : "unknown");
  }
}

async function provisionOnce(session: SandboxSession, options: ComputeBackendOptions): Promise<void> {
  if (options.provision === undefined) return;
  const key = options.provisionKey?.() ?? "default";
  const marker = ".puffle/provisioned";
  const existing = await session.readTextFile({ path: marker });
  if (existing !== null && existing.trim() === key) return;
  await options.provision(session);
  await session.writeTextFile({ path: marker, content: key });
}

/**
 * The narrowest of everything asked of one session computer.
 *
 * A policy is a ceiling rather than a request: `deny-all` anywhere wins, an
 *
 * allow list beats `allow-all`, and two allow lists intersect, so a restricted
 * turn cannot have its egress widened by a permissive turn that overlaps it.
 * An empty intersection is `deny-all` rather than everything.
 */
export function effectiveNetworkPolicy(policies: readonly SandboxNetworkPolicy[]): SandboxNetworkPolicy {
  if (policies.length === 0) return "allow-all";
  if (policies.some((policy) => policy === "deny-all")) return "deny-all";
  let domains: string[] | null = null;
  for (const policy of policies) {
    if (typeof policy === "string") continue;
    const allow = policy.allow;
    const named = Array.isArray(allow) ? allow : Object.keys(allow ?? {});
    domains = domains === null ? [...named] : domains.filter((domain) => named.includes(domain));
  }
  if (domains === null) return "allow-all";
  if (domains.length === 0) return "deny-all";
  return { allow: domains };
}

/**
 * Every eve session currently holding one computer, keyed by its name.
 *
 * Overlapping turns in one session computer must not stop it or loosen its
 * network policy independently. Both read this map: the last holder out stops
 * the machine, and a policy applies as the narrowest of the live ones. It is
 * process-local because it describes turns in flight rather than durable state.
 */
const holders = new Map<string, Map<symbol, SandboxNetworkPolicy | null>>();
const billingStops = new Set<string>();
/**
 * Computers asleep because a caller asked for it, while a session still holds
 * them. A stop does not end the session, so its heartbeat stays armed to watch
 * the computer its next turn wakes, and this is what tells that heartbeat not to
 * bill the machine in the meantime.
 */
const sleepingByRequest = new Set<string>();
const billingStopBoundaries = new Map<string, Date>();
const billingCloseRetryTimers = new Map<string, ReturnType<typeof setInterval>>();
const lifecycleQueues = new Map<string, Promise<void>>();
/**
 * The newest handle each eve session holds on each computer.
 *
 * Eve resumes the sandbox for every step and keeps only the newest handle per
 * session, so only that one is ever shut down or deleted. A session therefore
 * holds a computer once: opening it again retires the handle it replaces,
 * which lets go of that handle's holder and stops its billing heartbeat.
 */
const sessionHandles = new Map<string, { readonly holder: symbol; retire(): void }>();

function sessionHandleKey(name: string, sessionKey: string): string {
  return `${name}\0${sessionKey}`;
}

/** How long after its last use an attached computer may be reused without attaching again. */
export const COMPUTER_REUSE_IDLE_MS = 60 * 1_000;
/** How long one full attach is trusted before policy, billing and the machine are checked again. */
export const COMPUTER_REUSE_MAX_AGE_MS = 5 * 60 * 1_000;
/** A reused computer still records billing activity at least this often. */
const REUSE_BILLING_TOUCH_MS = 60 * 1_000;

interface WarmComputer {
  readonly identity: SessionComputerIdentity;
  readonly sandbox: SessionComputer;
  readonly root: string;
  readonly policy: ComputeBillingPolicy;
  readonly billingStarted: boolean;
  readonly attachedAt: number;
  lastUsedAt: number;
  touchedAt: number;
}

/**
 * Session computers this process attached in full moments ago, keyed by name.
 *
 * Eve reattaches the sandbox for every tool call, and a full attach repeats
 * policy, billing, provider lookup, start, desktop, idle policy, home and
 * workspace checks that cannot have changed seconds later. Within a short idle
 * window and a bounded age, a later attach by the same verified identity
 * reuses the machine instead. The durable owner is still resolved on every
 * attach and before every operation. A computer that is stopped, asleep,
 * deleted, unheld, or whose billing stopped is never reused, and any failed
 * operation forgets it. Another process can stop the machine without this one
 * knowing, so a reuse also asks the provider that it is still running, and
 * reads the billing policy and period again so a changed policy or a closed
 * period attaches in full. Each backend keeps its own.
 */
function reusableComputer(
  warmComputers: Map<string, WarmComputer>,
  name: string,
  resolution: ScopeResolution,
  identity: SessionComputerIdentity | undefined,
  now: number
): WarmComputer | undefined {
  const warm = warmComputers.get(name);
  // Only a live, verified request may skip the full attach; recovered state is
  // always checked again.
  if (warm === undefined || identity === undefined || resolution.source !== "live") return undefined;
  const usable = sameSessionComputerIdentity(warm.identity, identity)
    && now - warm.lastUsedAt < COMPUTER_REUSE_IDLE_MS
    && now - warm.attachedAt < COMPUTER_REUSE_MAX_AGE_MS
    && !billingStops.has(name)
    && !sleepingByRequest.has(name)
    && (holders.get(name)?.size ?? 0) > 0;
  if (!usable) {
    warmComputers.delete(name);
    return undefined;
  }
  return warm;
}

function sameComputePolicy(a: ComputeBillingPolicy, b: ComputeBillingPolicy): boolean {
  return a.mode === b.mode && a.revision === b.revision && a.deploymentBypass === b.deploymentBypass;
}

/** Forgets a reused computer as soon as any operation on it fails. */
function forgetOnFailure<T extends object>(session: T, forget: () => void): T {
  return new Proxy(session, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (result instanceof Promise) {
          return result.catch((error: unknown) => {
            forget();
            throw error;
          });
        }
        return result;
      };
    }
  });
}

async function exclusiveLifecycle<T>(name: string, work: () => Promise<T>): Promise<T> {
  const previous = lifecycleQueues.get(name) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const current = new Promise<void>((resolve) => { releaseQueue = resolve; });
  const queued = previous.then(() => current);
  lifecycleQueues.set(name, queued);
  await previous;
  try {
    return await work();
  } finally {
    releaseQueue();
    if (lifecycleQueues.get(name) === queued) lifecycleQueues.delete(name);
  }
}

function hold(name: string, holder: symbol): void {
  const live = holders.get(name) ?? new Map<symbol, SandboxNetworkPolicy | null>();
  live.set(holder, null);
  holders.set(name, live);
}

function release(name: string, holder: symbol): boolean {
  const live = holders.get(name);
  if (live === undefined) return true;
  live.delete(holder);
  if (live.size > 0) return false;
  holders.delete(name);
  return true;
}

/** Registers a non-Eve consumer that is actively using a persistent computer. */
export function holdComputer(scope: string): symbol {
  const holder = Symbol(`external:${scope}`);
  hold(sandboxNameForScope(scope), holder);
  return holder;
}

/** Releases a non-Eve consumer and reports whether the computer is now unused. */
export function releaseComputer(scope: string, holder: symbol): boolean {
  return release(sandboxNameForScope(scope), holder);
}

/** Backward-compatible holder for the legacy organization computer. */
export function holdOrganizationComputer(orgId: string): symbol {
  return holdComputer(orgId);
}

/** Backward-compatible release for the legacy organization computer. */
export function releaseOrganizationComputer(orgId: string, holder: symbol): boolean {
  return releaseComputer(orgId, holder);
}

function requestPolicy(name: string, holder: symbol, policy: SandboxNetworkPolicy): SandboxNetworkPolicy {
  const live = holders.get(name);
  if (live === undefined) return policy;
  const wanted: SandboxNetworkPolicy[] = [];
  // A retired handle may still narrow the machine, but never holds it again.
  if (live.has(holder)) live.set(holder, policy);
  else wanted.push(policy);
  for (const value of live.values()) if (value !== null) wanted.push(value);
  return effectiveNetworkPolicy(wanted);
}

function clearBillingCloseRetry(name: string): void {
  const timer = billingCloseRetryTimers.get(name);
  if (timer !== undefined) clearInterval(timer);
  billingCloseRetryTimers.delete(name);
}

function markBillingStopped(name: string, boundary: Date): void {
  billingStops.add(name);
  if (!billingStopBoundaries.has(name)) billingStopBoundaries.set(name, boundary);
}

async function closeBillingPeriod(
  name: string,
  orgId: string,
  computeKey: string,
  billing: ComputeBackendOptions["billing"]
): Promise<void> {
  if (billing === undefined) return;
  await billing.close(orgId, computeKey, billingStopBoundaries.get(name));
  billingStops.delete(name);
  billingStopBoundaries.delete(name);
  clearBillingCloseRetry(name);
}

function scheduleBillingCloseRetry(
  name: string,
  orgId: string,
  computeKey: string,
  billing: ComputeBackendOptions["billing"]
): void {
  if (billing === undefined || billingCloseRetryTimers.has(name)) return;
  const timer = setInterval(() => {
    void exclusiveLifecycle(name, async () => {
      // A stopped computer can still have holders whose handles have not yet
      // shut down. Its period must close even while those handles remain.
      if (!billingStops.has(name)) return;
      try {
        await closeBillingPeriod(name, orgId, computeKey, billing);
      } catch {
        // Keep the stopped period fenced and retry on the next interval.
      }
    });
  }, computeHeartbeatMilliseconds());
  timer.unref();
  billingCloseRetryTimers.set(name, timer);
}

/**
 * A billing step that outlived its timeout is still running. Once it settles, a
 * period it opened is closed unless a later attach now holds the computer, in
 * which case that attach's heartbeat owns the period.
 */
function reconcileLateBilling(
  name: string,
  orgId: string,
  computeKey: string,
  billing: ComputeBackendOptions["billing"],
  late: Promise<unknown>
): void {
  if (billing === undefined) return;
  void late.then(
    () => exclusiveLifecycle(name, async () => {
      if ((holders.get(name)?.size ?? 0) > 0) return;
      markBillingStopped(name, new Date());
      try {
        await closeBillingPeriod(name, orgId, computeKey, billing);
      } catch {
        scheduleBillingCloseRetry(name, orgId, computeKey, billing);
      }
    }),
    () => undefined
  );
}

async function billingStep(
  step: string,
  scope: ComputerStepScope,
  name: string,
  orgId: string,
  computeKey: string,
  billing: ComputeBackendOptions["billing"],
  work: () => Promise<void>
): Promise<void> {
  const pending = work();
  try {
    await traceComputerStep(step, scope, () => pending, COMPUTER_LOOKUP_TIMEOUT_MS);
  } catch (error) {
    if (error instanceof ComputerStepTimeoutError) reconcileLateBilling(name, orgId, computeKey, billing, pending);
    throw error;
  }
}

async function sleepResolvedComputer(
  sandbox: SessionComputer,
  orgId: string,
  identity: SessionComputerIdentity | undefined,
  browser: "stop" | "if-idle" = "if-idle"
): Promise<void> {
  if (identity === undefined) {
    await sleepComputer(sandbox, orgId);
    return;
  }
  await sleepSessionComputer(sandbox, orgId, identity.sessionId, { browser });
}

/**
 * The persistent-compute sandbox provider implementation for eve.
 *
 * eve calls `start` for a session's first sandbox open and `resume` for one
 * that already captured durable state. Both resolve the same way: the eve
 * session's verified scope decides between a retained computer and the
 * throwaway fallback provider. `prepare` runs once per deployment and carries
 * the fallback provider's own artifact, because persistent computers are
 * provisioned in place on first attach while the throwaway still uses eve's
 * template model.
 */
export function computeBackend(
  options: ComputeBackendOptions
): SandboxProviderImplementation<undefined, ComputePreparedArtifact, ComputeSessionState, ComputeExtensions> {
  const warmComputers = new Map<string, WarmComputer>();
  const liveLifecycles = new Map<string, ComputeLifecycle>();
  async function open(
    context: SandboxSessionContext,
    artifact: ComputePreparedArtifact,
    existingMetadata: unknown,
    resumeFallbackState?: SandboxJson
  ): Promise<{ connection: SandboxConnection<ComputeExtensions>; state: ComputeSessionState }> {
    await options.initializeSession?.(context.session);
    const input: ComputeBackendCreateInput = {
      sessionKey: context.session.id,
      tags: { sessionId: context.session.id },
      ...(existingMetadata === undefined ? {} : { existingMetadata })
    };
    const resolution = options.resolveScope(input);
    const fallbackOrThrow = async (reason: string): Promise<{ connection: SandboxConnection<ComputeExtensions>; state: ComputeSessionState }> => {
      if (options.fallback !== undefined && (options.allowFallback?.(input, reason, resolution) ?? true)) {
        const opened = resumeFallbackState === undefined
          ? await options.fallback.implementation.start(context, undefined, artifact.fallback ?? null)
          : { connection: await options.fallback.implementation.resume(context, artifact.fallback ?? null, resumeFallbackState), state: resumeFallbackState };
        try {
          await options.onFallback?.(input, reason, resolution);
        } catch {
          console.warn("[computer] fallback observer failed");
        }
        return { connection: opened.connection, state: { kind: "fallback" as const, state: opened.state } };
      }
      throw new Error(reason);
    };
    // A recorded fallback state means this session already ran on the
    // fallback backend; it keeps that machine for the rest of its life, or
    // files written there become unreachable when a later admission check
    // would move it to a computer.
    if (resumeFallbackState !== undefined) {
      return await fallbackOrThrow("persistent computer identity could not be resolved");
    }
    let identity = resolution.identity;
    let recoveredMetadata = resolution.metadata;
    if (options.resolveComputerIdentity !== undefined) {
      if (identity === undefined) {
        return await fallbackOrThrow("persistent computer identity could not be resolved");
      }
      const owner = identity;
      const durableIdentity = await traceComputerStep(
        "resolve_owner",
        owner,
        () => options.resolveComputerIdentity!(owner),
        COMPUTER_LOOKUP_TIMEOUT_MS
      );
      if (durableIdentity === null) {
        return await fallbackOrThrow("persistent computer ownership could not be verified");
      }
      identity = durableIdentity;
      if (resolution.metadata !== undefined && !sameSessionComputerIdentity(durableIdentity, resolution.identity!)) {
        if (resolution.source === "live") {
          // A workspace move can leave an old captured provider id behind.
          // Live verified auth and the current durable generation win, so
          // attach the newly derived VM rather than falling back or reusing it.
          recoveredMetadata = undefined;
        } else {
          return await fallbackOrThrow("recovered computer identity does not match the durable owner");
        }
      }
    }
    if (resolution.source === "recovered" && options.verifyRecoveredScope !== undefined) {
      const sessionId = input.tags?.sessionId;
      if (typeof sessionId !== "string" || !(await options.verifyRecoveredScope(sessionId, resolution.scope))) {
        return await fallbackOrThrow("recovered computer ownership could not be verified");
      }
    }
    const scope = identity?.machineKey ?? resolution.scope;
    const orgId = identity?.orgId ?? resolution.scope;
    const computeKey = identity?.machineKey ?? "legacy:org";
    if (!computerAllowed(orgId)) {
      return await fallbackOrThrow(`${orgId} is not allowed a computer: add it to PUFFLE_COMPUTER_ORGS`);
    }
    if (identity !== undefined && !sessionComputerAdmissionEnabled()) {
      return await fallbackOrThrow("session computers are not admitted until keyed billing is activated");
    }
    const name = sandboxNameForScope(scope);
    const stepScope = { orgId, sessionId: identity?.sessionId };
    const lockWaitedAt = Date.now();
    return await exclusiveLifecycle(name, async () => {
    const lockWaitMs = Date.now() - lockWaitedAt;
    if (lockWaitMs >= COMPUTER_STEP_LOG_THRESHOLD_MS) {
      console.info(JSON.stringify(computerStepRecord("lifecycle_lock", stepScope, lockWaitMs, undefined)));
    }
    let warm = reusableComputer(warmComputers, name, resolution, identity, Date.now());
    if (warm !== undefined) {
      const candidate = warm;
      const resolvePolicy = options.billing === undefined ? undefined : options.resolvePolicy;
      // The billing policy and period are read again with the machine state, in
      // parallel: a grant revoked since the full attach must reach the billing
      // period now, not when the reuse window ends, and a period another holder
      // closed (a failed direct attach, for one) must be opened again. Either
      // attaches in full.
      const isOpen = candidate.billingStarted ? options.billing?.isOpen : undefined;
      const reusable = await traceComputerStep("reuse_state", stepScope, async () => {
        const [, current, open] = await Promise.all([
          candidate.sandbox.refresh(),
          resolvePolicy?.(orgId),
          isOpen?.(orgId, computeKey)
        ]);
        return candidate.sandbox.state === "started"
          && (current === undefined || sameComputePolicy(current, candidate.policy))
          && open !== false;
      }, COMPUTER_LOOKUP_TIMEOUT_MS).catch(() => false);
      if (!reusable) {
        warmComputers.delete(name);
        warm = undefined;
      }
    }
    const holder = Symbol(input.sessionKey);
    let policy: ComputeBillingPolicy;
    let billingStarted = false;
    let sandbox: SessionComputer;
    let root: string;
    if (warm !== undefined) {
      // Same verified owner, attached in full moments ago and still held:
      // nothing the full attach checks can have changed since.
      policy = warm.policy;
      billingStarted = warm.billingStarted;
      sandbox = warm.sandbox;
      root = warm.root;
      warm.lastUsedAt = Date.now();
      hold(name, holder);
      if (billingStarted && warm.lastUsedAt - warm.touchedAt >= REUSE_BILLING_TOUCH_MS) {
        try {
          await traceComputerStep("reuse_touch", stepScope, () => options.billing!.touch(orgId, computeKey), COMPUTER_LOOKUP_TIMEOUT_MS);
        } catch (error) {
          release(name, holder);
          warmComputers.delete(name);
          throw error;
        }
        warm.touchedAt = Date.now();
      }
    } else {
    await traceComputerStep("validate_scope", stepScope, async () => { await options.validateScope?.(orgId); }, COMPUTER_LOOKUP_TIMEOUT_MS);
    policy = options.billing === undefined || options.resolvePolicy === undefined
      ? { mode: "billable" as const, revision: 0 }
      : await traceComputerStep("resolve_policy", stepScope, () => options.resolvePolicy!(orgId), COMPUTER_LOOKUP_TIMEOUT_MS);
    const currentPolicy = policy;
    if (billingStops.has(name) && options.billing !== undefined) {
      try {
        await closeBillingPeriod(name, orgId, computeKey, options.billing);
      } catch (error) {
        scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
        throw error;
      }
    }
    sleepingByRequest.delete(name);
    if (options.billing?.synchronize !== undefined) {
      const synchronize = options.billing.synchronize;
      await billingStep("billing_sync", stepScope, name, orgId, computeKey, options.billing, () => synchronize(orgId, computeKey, currentPolicy));
      billingStarted = true;
    } else {
      await billingStep("billing_begin", stepScope, name, orgId, computeKey, options.billing, async () => {
        await options.billing?.begin?.(orgId, computeKey, currentPolicy.mode === "billable");
      });
      billingStarted = options.billing !== undefined;
    }
    hold(name, holder);
    try {
      if (identity !== undefined && options.resolveComputerIdentity !== undefined) {
        const owner = identity;
        const current = await traceComputerStep("verify_owner", stepScope, () => options.resolveComputerIdentity!(owner), COMPUTER_LOOKUP_TIMEOUT_MS);
        if (current === null || !sameSessionComputerIdentity(current, identity)) {
          throw new SandboxOwnershipError("the verified session computer owner changed");
        }
      }
      // A turn that reaches for files or a shell needs the machine, not the
      // screen, so the desktop and the person's browser are started here and
      // left to finish behind the turn. Whoever opens the screen next asks for
      // it again and waits there, and anything that drives the browser joins
      // the same per-machine queue and so waits for it.
      const attachOptions = {
        ...(recoveredMetadata !== undefined ? { sandboxId: recoveredMetadata.sandboxId } : {}),
        browser: "detached" as const
      };
      if (options.attach === undefined && identity === undefined) {
        return await fallbackOrThrow("persistent computer identity could not be resolved");
      }
      const owner = identity;
      const attach = (): Promise<SessionComputer> => options.attach !== undefined
        ? traceComputerStep("attach", stepScope, () =>
            withComputerStartupDiagnostics("attach", () => options.attach!(scope, attachOptions)))
        : traceComputerStep("attach", stepScope, () => withComputerStartupDiagnostics("attach", async () => {
            try {
              return await attachSessionComputer(owner!, attachOptions);
            } catch (error) {
              if (!(error instanceof SandboxRetentionExpiredError)) throw error;
              return await attachSessionComputer(owner!, { browser: attachOptions.browser });
            }
          }));
      const rootDirectory = async (machine: SessionComputer): Promise<string> =>
        (await traceComputerStep("root_dir", stepScope, () => machine.homeDirectory(), COMPUTER_LOOKUP_TIMEOUT_MS)) ?? DEFAULT_ROOT;
      sandbox = await attach();
      try {
        root = await rootDirectory(sandbox);
      } catch (error) {
        if (!(error instanceof ComputerStepTimeoutError)) throw error;
        // A machine rebooted from inside, or wedged, can still be reported
        // started while nothing on it answers, so nothing else ever restarts
        // it. Restart it once: its disk survives, its running processes do not.
        const unresponsive = sandbox;
        await traceComputerStep("restart_unresponsive", stepScope, () => unresponsive.stop());
        sandbox = await attach();
        root = await rootDirectory(sandbox);
      }
    } catch (error) {
      release(name, holder);
      if (billingStarted) {
        markBillingStopped(name, new Date());
        try {
          await closeBillingPeriod(name, orgId, computeKey, options.billing);
        } catch (closeError) {
          scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
          throw new AggregateError([error, closeError], "provider attach and billing cleanup failed");
        }
      }
      if (error instanceof SandboxOwnershipError) {
        return await fallbackOrThrow(error.message);
      }
      throw error;
    }
    }
    const expectedIdentity = identity;
    const beforeUse = expectedIdentity === undefined || options.resolveComputerIdentity === undefined
        ? undefined
        : async () => {
            const current = await options.resolveComputerIdentity!(expectedIdentity);
            if (current === null || !sameSessionComputerIdentity(current, expectedIdentity)) {
              throw new SandboxOwnershipError("the verified session computer owner changed");
            }
          };
    const environment = expectedIdentity === undefined || options.commandEnvironment === undefined
      ? undefined
      : () => options.commandEnvironment!(expectedIdentity);
    const built = buildSession(
      sandbox,
      name,
      root,
      (policy) => requestPolicy(name, holder, policy),
      beforeUse,
      environment,
      identity === undefined ? undefined : { orgId, sessionId: identity.sessionId, sandboxId: sandbox.id }
    );
    const session = identity === undefined
      ? built
      : forgetOnFailure(built, () => {
          if (warmComputers.get(name)?.sandbox === sandbox) warmComputers.delete(name);
        });
    if (warm === undefined) {
    try {
      // Eve anchors attachments and built-in file tools at /workspace even
      // when this provider's shell starts in the machine user's home. Create
      // that directory as the VM user before any file staging can run. Never
      // change ownership or permissions of an existing customer directory.
      await traceComputerStep("workspace_dir", stepScope, async () => {
        await beforeUse?.();
        const result = await sandbox.shell.executeCommand(
          'if [ ! -e /workspace ]; then if [ "$(id -u)" = 0 ]; then install -d -m 755 /workspace; '
          + 'else sudo -n install -d -m 755 -o "$(id -u)" -g "$(id -g)" /workspace; fi; fi; '
          + 'test -d /workspace && test -w /workspace',
          undefined,
          undefined,
          COMPUTER_LOOKUP_TIMEOUT_MS / 1_000
        );
        if (result.exitCode !== 0) throw new Error("the Eve sandbox /workspace directory is not writable");
      }, COMPUTER_LOOKUP_TIMEOUT_MS);
      await traceComputerStep("provision", stepScope, () => provisionOnce(session, options));
      await traceComputerStep("restore_files", stepScope, () => restoreFilesOnce(session, options, identity));
      if (billingStarted) await options.billing?.touch(orgId, computeKey);
    } catch (error) {
      const lastHolder = release(name, holder);
      let stopped = false;
      if (lastHolder) {
        stopped = await sleepResolvedComputer(sandbox, orgId, identity).then(() => true, () => false);
      }
        if (lastHolder && billingStarted && stopped) {
          try {
            await closeBillingPeriod(name, orgId, computeKey, options.billing);
          } catch {
            markBillingStopped(name, new Date());
            scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
          }
        }
      throw error;
    }
    if (identity !== undefined) {
      const attachedAt = Date.now();
      warmComputers.set(name, {
        identity, sandbox, root, policy, billingStarted, attachedAt, lastUsedAt: attachedAt, touchedAt: attachedAt
      });
    }
    }
    let billingCloseRetries = 0;
    const billingHeartbeat = billingStarted ? setInterval(() => {
      void exclusiveLifecycle(name, async () => {
        if (billingStops.has(name)) {
          try {
            await closeBillingPeriod(name, orgId, computeKey, options.billing);
            clearInterval(billingHeartbeat);
          } catch {
            billingCloseRetries += 1;
            if (billingCloseRetries >= BILLING_CLOSE_RETRY_LIMIT) {
              clearInterval(billingHeartbeat);
              scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
            }
          }
          return;
        }
        if (!holders.has(name)) {
          clearInterval(billingHeartbeat);
          return;
        }
        // Asleep by request: nothing is running, so touching billing here
        // would open a period for a machine the caller paid to stop. A wake
        // clears this in `create`, and the heartbeat picks it up again.
        if (sleepingByRequest.has(name)) return;
        const boundary = new Date();
        try {
          const current = options.billing === undefined || options.resolvePolicy === undefined
            ? policy
            : await options.resolvePolicy(orgId);
          await options.billing?.synchronize?.(orgId, computeKey, current, boundary);
          await options.billing?.touch(orgId, computeKey);
          // Billed and held, so the provider's idle timer must not pause the
          // machine underneath a command that is still running.
          await sandbox.markActive?.().catch(() => undefined);
        } catch {
          warmComputers.delete(name);
          const stopped = await sleepResolvedComputer(sandbox, orgId, identity).then(() => true, () => false);
          if (!stopped) return;
          markBillingStopped(name, boundary);
          try {
            await options.billing?.close(orgId, computeKey, boundary);
            billingStops.delete(name);
            billingStopBoundaries.delete(name);
            clearInterval(billingHeartbeat);
          } catch {
            billingCloseRetries += 1;
            if (billingCloseRetries >= BILLING_CLOSE_RETRY_LIMIT) {
              clearInterval(billingHeartbeat);
              scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
            }
          }
        }
      });
    }, computeHeartbeatMilliseconds()) : undefined;
    billingHeartbeat?.unref();
    const handleKey = sessionHandleKey(name, input.sessionKey);
    const replaced = sessionHandles.get(handleKey);
    sessionHandles.set(handleKey, {
      holder,
      retire() {
        release(name, holder);
        if (billingHeartbeat !== undefined) clearInterval(billingHeartbeat);
      }
    });
    if (replaced !== undefined && replaced.holder !== holder) replaced.retire();
    const forgetHandle = () => {
      if (sessionHandles.get(handleKey)?.holder === holder) sessionHandles.delete(handleKey);
      if (liveLifecycles.get(context.session.id) === lifecycle) liveLifecycles.delete(context.session.id);
    };
    const metadata: ComputeSessionMetadata = identity === undefined
      ? { sandboxId: sandbox.id, name, scope }
      : {
          version: identity.version,
          orgId: identity.orgId,
          sessionId: identity.sessionId,
          ownerGeneration: identity.ownerGeneration,
          machineKey: identity.machineKey,
          sandboxId: sandbox.id,
          name
        };
    const lifecycle: ComputeLifecycle = {
        /**
         * A permanent deletion: the machine and its disk go away, and the next
         * attach under this identity provisions a clean one, because the marker
         * that records provisioning lived on the deleted disk.
         *
         * A computer another session is still holding is refused rather than
         * deleted. Eve's contract is that the sandbox is gone when this call
         * resolves, so reporting success while another session keeps working on
         * that filesystem would be the wrong answer in the more dangerous
         * direction. Billing closes here because a deleted machine cannot be
         * woken again by the session that let go of it.
         */
        async onSandboxDelete() {
          await exclusiveLifecycle(name, async () => {
            await beforeUse?.();
            if ((holders.get(name)?.size ?? 0) > 1) {
              throw new Error("another session is still holding this computer, so it was not deleted");
            }
            warmComputers.delete(name);
            await deleteComputer(sandbox, orgId, identity?.sessionId);
            release(name, holder);
            forgetHandle();
            sleepingByRequest.delete(name);
            if (billingStarted) {
              try {
                await closeBillingPeriod(name, orgId, computeKey, options.billing);
              } catch (error) {
                markBillingStopped(name, new Date());
                scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
                throw error;
              }
            }
            if (billingHeartbeat !== undefined && !billingStops.has(name)) clearInterval(billingHeartbeat);
          });
        },
        /**
         * An authored stop, which is the same sleep as a shutdown without the
         * session letting go: the computer is still this session's, and its next
         * turn starts it again by name. A computer another session is still
         * holding stays awake, and a provider that refuses to sleep it says so,
         * because a stop that reports success while the machine bills on is the
         * cost the caller asked to stop.
         */
        async onSandboxStop() {
          await exclusiveLifecycle(name, async () => {
            await beforeUse?.();
            if ((holders.get(name)?.size ?? 0) > 1) return;
            warmComputers.delete(name);
            await sleepResolvedComputer(sandbox, orgId, identity, "stop");
            /**
             * The heartbeat stays armed and is told the machine is asleep
             * instead, because clearing it would leave this computer
             * unmonitored: the session keeps its handle, another session
             * sharing the computer can wake it and let go again, and the
             * timer that would then be watching it is this one.
             */
            sleepingByRequest.add(name);
            if (billingStarted) {
              try {
                await closeBillingPeriod(name, orgId, computeKey, options.billing);
              } catch (error) {
                markBillingStopped(name, new Date());
                scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
                throw error;
              }
            }
          });
        },
        /**
         * Shutdown stops the compute and leaves the disk alone: the computer is
         * asleep, not gone, and the next turn starts it again by name. It only
         * stops once every session sharing this computer has let go, because one
         * turn ending is not the machine going idle.
         */
        async onRuntimeShutdown() {
          await exclusiveLifecycle(name, async () => {
          const lastHolder = release(name, holder);
          if (lastHolder) warmComputers.delete(name);
          const stopped = lastHolder
            ? await sleepResolvedComputer(sandbox, orgId, identity).then(() => true, () => false)
            : false;
          if (lastHolder && !stopped) {
            hold(name, holder);
            return;
          }
          forgetHandle();
          if (lastHolder && stopped) sleepingByRequest.delete(name);
          if (lastHolder && billingStarted && stopped) {
            try {
              await closeBillingPeriod(name, orgId, computeKey, options.billing);
            } catch (error) {
              markBillingStopped(name, new Date());
              scheduleBillingCloseRetry(name, orgId, computeKey, options.billing);
              throw error;
            }
          }
          if (billingHeartbeat !== undefined && !billingStops.has(name)) clearInterval(billingHeartbeat);
          });
        }
    };
    liveLifecycles.set(context.session.id, lifecycle);
    return {
      state: { kind: "computer" as const, metadata },
      connection: {
        workspaceRoot: root,
        spawn: async input => await session.spawn(input),
        readFile: async input => await session.readFile(input),
        readBinaryFile: async input => await session.readBinaryFile(input),
        readTextFile: async input => await session.readTextFile(input),
        writeFiles: async input => await session.writeFiles(input),
        removePath: async input => await session.removePath(input),
        stop: () => lifecycle.onSandboxStop(),
        close: () => lifecycle.onRuntimeShutdown(),
        extensions: { id: session.id, setNetworkPolicy: policy => session.setNetworkPolicy(policy) }
      }
    };
      });
  }

  return {
    async prepare(context) {
      // A refused persistent attach still opens the throwaway sandbox from
      // this authored environment's template. eve prepares only the outer
      // provider, so delegate the same preparation to the fallback here.
      const fallback = options.fallback?.implementation;
      if (fallback === undefined || typeof fallback.prepare !== "function") return { version: 1, fallback: null };
      return { version: 1, fallback: await fallback.prepare(context) };
    },
    async start(context, _openOptions, artifact) {
      return await open(context, artifact, undefined);
    },
    async resume(context, artifact, state) {
      if (state.kind === "fallback") {
        return (await open(context, artifact, state.state, state.state)).connection;
      }
      // Records captured before the kind tag carry the 0.63 shape
      // {backendName, metadata, sessionKey}; the metadata blob is exactly the
      // existingMetadata the old create path resolved on every restart.
      const legacy = state as unknown as { readonly metadata?: unknown };
      const existingMetadata = legacy.metadata === undefined ? state : legacy.metadata;
      if (isVercelFallbackMetadata(existingMetadata)) {
        // The vercel provider needs its versioned session state back, not the
        // bare blob a 0.63 record stored.
        const fallbackState = { version: 3, ...(existingMetadata as Record<string, unknown>) } as unknown as SandboxJson;
        return (await open(context, artifact, existingMetadata, fallbackState)).connection;
      }
      return (await open(context, artifact, existingMetadata)).connection;
    },
    async onSessionEnd(context, state, ended) {
      ended.signal?.throwIfAborted();
      if (state?.kind === "fallback") {
        if (options.fallback === undefined) throw new Error("the stored fallback provider is unavailable for cleanup");
        await options.fallback.implementation.onSessionEnd(context, state.state, ended);
        return;
      }
      const live = liveLifecycles.get(context.session.id);
      if (live !== undefined) {
        if (ended.reason === "deleted") await live.onSandboxDelete();
        else {
          await live.onSandboxStop();
          await live.onRuntimeShutdown();
        }
        return;
      }
      await options.initializeSession?.(context.session);
      const input: ComputeBackendCreateInput = {
        sessionKey: context.session.id,
        tags: { sessionId: context.session.id },
        ...(state === null ? {} : { existingMetadata: state.metadata })
      };
      const resolution = options.resolveScope(input);
      if (resolution.scope === null) {
        if (state !== null) throw new SandboxOwnershipError("computer ownership could not be verified for cleanup");
        await options.fallback?.implementation.onSessionEnd(context, null, ended);
        return;
      }
      const identity = resolution.identity === undefined ? undefined
        : await options.resolveComputerIdentity?.(resolution.identity);
      if (resolution.identity !== undefined && (identity == null || !sameSessionComputerIdentity(identity, resolution.identity))) {
        throw new SandboxOwnershipError("session computer ownership could not be verified for cleanup");
      }
      if (resolution.source === "recovered" && identity === undefined
        && !(await options.verifyRecoveredScope?.(context.session.id, resolution.scope))) {
        throw new SandboxOwnershipError("recovered computer ownership could not be verified for cleanup");
      }
      const scope = identity?.machineKey ?? resolution.scope;
      const orgId = identity?.orgId ?? resolution.scope;
      await options.validateScope?.(orgId);
      const name = sandboxNameForScope(scope);
      await exclusiveLifecycle(name, async () => {
        if ((holders.get(name)?.size ?? 0) > 0) {
          if (ended.reason === "deleted") throw new Error("another session is still holding this computer, so it was not deleted");
          return;
        }
        const machine = await (options.find ?? findOwnedComputer)(scope, identity ?? undefined);
        if (machine !== null) {
          if (ended.reason === "deleted") await deleteComputer(machine, orgId, identity?.sessionId);
          else await sleepResolvedComputer(machine, orgId, identity ?? undefined, "stop");
        }
        warmComputers.delete(name);
        sleepingByRequest.delete(name);
        await closeBillingPeriod(name, orgId, identity?.machineKey ?? "legacy:org", options.billing);
      });
    }
  };
}
