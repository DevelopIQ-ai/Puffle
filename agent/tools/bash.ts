import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { defineTool } from "eve/tools";
import { z } from "zod";
import {
  backgroundCommand,
  backgroundStatus,
  DEFAULT_TIMEOUT_MS,
  detachedStopCommand,
  effectiveTimeout,
  foregroundCommand,
  JOB_ID_PATTERN,
  jobPaths,
  MAX_TIMEOUT_MS,
  parseJobReport,
  stopCommand,
  truncateTail,
  waitCommand
} from "../lib/bash-command.ts";

/** Where commands run, as eve's own file tools and attachments do. */
const WORKSPACE = "/workspace";

/**
 * Replaces eve's built-in bash, which takes only a command and waits for it to
 * exit with no limit. A command that never exits, such as a dev server, held
 * the whole turn. This one waits up to a timeout and then returns, leaving a
 * command that is still working running as a job the model can wait for again,
 * and runs a long-lived command in the background.
 */

/**
 * just-bash runs each command inside this process. It has no setsid, nohup or
 * kill and no processes to detach, so a command runs as itself and is stopped
 * at its timeout, and there are no jobs to leave running or wait on.
 */
function inProcessShell(): boolean {
  return process.env.PUFFLE_DEV_SANDBOX === "justbash";
}

const NO_JOBS = "This computer runs one command at a time, so it cannot keep a command running as a job. Run it in the foreground with a timeout_ms long enough for it to finish.";

const IN_PROCESS = inProcessShell();
const JOBS_OFF = IN_PROCESS ? " Not available on this computer, which runs one command at a time." : "";

const inputSchema = z.object({
  command: z.string().min(1).optional().describe("The shell command to execute. Required unless job is set."),
  job: z.string().regex(JOB_ID_PATTERN).optional()
    .describe(`The id of a job from an earlier call, background or still running at its timeout. Instead of running a command, waits up to timeout_ms for that job and returns as soon as it ends, with its exit code and the end of its output.${JOBS_OFF}`),
  workdir: z.string().min(1).max(1000).optional()
    .describe("Directory to run the command in. Defaults to /workspace. Prefer this to cd inside the command."),
  timeout_ms: z.number().int().min(0).optional()
    .describe(`Maximum time to wait, in milliseconds. Defaults to ${DEFAULT_TIMEOUT_MS} (2 minutes); the limit is ${MAX_TIMEOUT_MS} (5 minutes). ${IN_PROCESS ? "A command still running when it is reached is stopped." : "A command still running when it is reached keeps running as a job."}`),
  timeout: z.number().int().min(0).optional().describe("Same as timeout_ms, in milliseconds."),
  background: z.boolean().optional()
    .describe(`Start the command and return after a few seconds, leaving it running. Use it for dev servers, watchers and anything that does not exit on its own. Do not add & to the command.${JOBS_OFF}`)
}).strict();

type BashInput = z.infer<typeof inputSchema>;

type BashOutput = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut?: boolean;
  running?: boolean;
  note?: string;
  job?: { id: string; log: string; stop: string };
};

type Process = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  wait(): Promise<{ exitCode: number }>;
  kill(): Promise<void>;
};

type Sandbox = {
  run(options: { command: string; workingDirectory?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  spawn(options: { command: string; workingDirectory?: string; abortSignal?: AbortSignal }): Promise<Process>;
};

/** Collects a stream as it arrives, so output read so far is available at a timeout. */
function collect(stream: ReadableStream<Uint8Array>): { text(): string; done: Promise<void> } {
  const decoder = new TextDecoder();
  let text = "";
  const reader = stream.getReader();
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      // A stream torn down at a timeout keeps what it already delivered.
    }
  })();
  return { text: () => text, done };
}

/** Races work against a timer that is always cleared, so no wait outlives the call. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function finished(exitCode: number | null, stdout: string, stderr: string, extra: Partial<BashOutput> = {}, sizes?: { stdoutBytes: number; stderrBytes: number }): BashOutput {
  const out = truncateTail(stdout, sizes?.stdoutBytes);
  const err = truncateTail(stderr, sizes?.stderrBytes);
  return { exitCode, stdout: out.output, stderr: err.output, truncated: out.truncated || err.truncated, ...extra };
}

async function runBackground(sandbox: Sandbox, command: string, workingDirectory: string): Promise<BashOutput> {
  const jobId = randomUUID().slice(0, 8);
  const { log } = jobPaths(jobId);
  const result = await sandbox.run({ command: backgroundCommand(command, jobId), workingDirectory });
  const status = backgroundStatus(result.stdout);
  const job = { id: jobId, log, stop: stopCommand(jobId) };
  // A job that already ended, such as a server that failed to start, reports its own exit code.
  if (status.exitCode !== null) return finished(status.exitCode, status.log, result.stderr, { running: false, job });
  // A launch that failed, such as a jobs directory that could not be made, started nothing.
  if (result.exitCode !== 0) return finished(result.exitCode, status.log, result.stderr, { running: false, job });
  return finished(result.exitCode, status.log, result.stderr, { running: true, job });
}

/** Extra time the waiting call may take beyond the wait itself before it is given up on. */
const WAIT_GRACE_MS = 30_000;

function stillRunning(jobId: string, timeoutMs: number, stdout: string, stderr: string, sizes?: { stdoutBytes: number; stderrBytes: number }): BashOutput {
  const { log } = jobPaths(jobId);
  const note = `Still running after ${timeoutMs} ms, so it was left running as job ${jobId} with its output going to ${log}. Call bash with job: "${jobId}" to wait for it; that returns as soon as it ends. Run job.stop to stop it.`;
  return finished(null, stdout, stderr, { running: true, timedOut: true, note, job: { id: jobId, log, stop: stopCommand(jobId) } }, sizes);
}

/**
 * Runs one waiting script, which may also start the job, and reads its report.
 * When owned, the job belongs to this call: if the call fails or is cancelled
 * before the job is reported, its process group is stopped. That stop is
 * detached, because a cancelled turn's own sandbox calls are aborted too.
 */
async function awaitJob(
  sandbox: Sandbox,
  options: { jobId: string; timeoutMs: number; command: (marker: string) => string; workingDirectory?: string; abortSignal: AbortSignal | undefined; owned: boolean }
): Promise<BashOutput> {
  const { jobId, timeoutMs } = options;
  const marker = `__puffle_job_${randomUUID().slice(0, 8)}__`;
  const stopOwned = async () => {
    if (options.owned) await sandbox.run({ command: detachedStopCommand(jobId) }).catch(() => undefined);
  };
  try {
    const process = await sandbox.spawn({
      command: options.command(marker),
      ...(options.workingDirectory ? { workingDirectory: options.workingDirectory } : {}),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {})
    });
    const stdout = collect(process.stdout);
    const stderr = collect(process.stderr);
    const exit = process.wait();
    exit.catch(() => undefined);
    const outcome = await within(exit, timeoutMs + WAIT_GRACE_MS);
    if (outcome === "timeout") {
      await process.kill().catch(() => undefined);
      if (options.abortSignal?.aborted) await stopOwned();
      return stillRunning(jobId, timeoutMs, "", "");
    }
    await within(Promise.all([stdout.done, stderr.done]), 2_000);
    const report = parseJobReport(stdout.text(), marker);
    // A cancelled wait can end with an exit code instead of throwing, and its job must not outlive the Stop.
    if (report === null || (options.abortSignal?.aborted && typeof report.status !== "number")) await stopOwned();
    // No report means the launch itself failed, so its own output says why.
    if (report === null) return finished(outcome.exitCode === 0 ? 1 : outcome.exitCode, stdout.text(), stderr.text());
    if (report.status === "missing") return finished(1, "", `No job ${jobId} is on this computer. It may have been started on an earlier computer.`);
    const extra = report.truncated ? { truncated: true } : {};
    if (report.status === "running") return { ...stillRunning(jobId, timeoutMs, report.stdout, report.stderr, report), ...extra };
    if (report.status === "stopped") return finished(143, report.stdout, report.stderr, { ...extra, note: `Job ${jobId} was stopped before it finished, so it has no exit code of its own.` }, report);
    return finished(report.status, report.stdout, report.stderr, extra, report);
  } catch (error) {
    await stopOwned();
    throw error;
  }
}

async function runInProcess(sandbox: Sandbox, command: string, input: BashInput, workingDirectory: string, abortSignal: AbortSignal | undefined): Promise<BashOutput> {
  const timeoutMs = effectiveTimeout(input.timeout_ms ?? input.timeout);
  const child = await sandbox.spawn({ command, workingDirectory, ...(abortSignal ? { abortSignal } : {}) });
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  const exit = child.wait();
  exit.catch(() => undefined);
  const outcome = await within(exit, timeoutMs);
  if (outcome === "timeout") await child.kill().catch(() => undefined);
  await within(Promise.all([stdout.done, stderr.done]), 2_000);
  if (outcome !== "timeout") return finished(outcome.exitCode, stdout.text(), stderr.text());
  return finished(null, stdout.text(), stderr.text(), { timedOut: true, note: `Stopped after ${timeoutMs} ms. ${NO_JOBS}` });
}

async function runForeground(sandbox: Sandbox, command: string, input: BashInput, workingDirectory: string, abortSignal: AbortSignal | undefined): Promise<BashOutput> {
  const jobId = randomUUID().replaceAll("-", "").slice(0, 8);
  const timeoutMs = effectiveTimeout(input.timeout_ms ?? input.timeout);
  return awaitJob(sandbox, { jobId, timeoutMs, command: (marker) => foregroundCommand(command, jobId, timeoutMs, marker), workingDirectory, abortSignal, owned: true });
}

async function waitForJob(sandbox: Sandbox, jobId: string, input: BashInput, abortSignal: AbortSignal | undefined): Promise<BashOutput> {
  const timeoutMs = effectiveTimeout(input.timeout_ms ?? input.timeout);
  return awaitJob(sandbox, { jobId, timeoutMs, command: (marker) => waitCommand(jobId, timeoutMs, marker), abortSignal, owned: false });
}

/** What the model reads about bash. A computer that runs one command at a time has no jobs to describe. */
export function bashDescription(inProcess: boolean): string {
  const [first, waits, jobs, background, ...rest] = [
    "Execute a shell command in the sandbox and return its exit code and output.",
    `It waits up to timeout_ms (default ${DEFAULT_TIMEOUT_MS} ms, at most ${MAX_TIMEOUT_MS} ms). A command still running then is not stopped: it keeps running as a job, and the result gives the job's id, log and stop command.`,
    "To wait for a job, from background: true or one still running at its timeout, call bash with job set to its id instead of command. It returns the moment the job ends, so use it rather than sleep to wait for a build, install or download.",
    "For a dev server, watcher or anything that does not exit on its own, set background: true instead of adding &. It returns after a few seconds with the first output, the job's log file and a command to stop it, and the process keeps running.",
    "Long output keeps its last lines.",
    // The rule for the workspace variables lives here rather than in the computer
    // capability, whose compact form is sent every turn under a fixed budget.
    "Commands get the environment variables a person put on the computer; workspace info computer lists their names. Use them as $NAME. Output and file reads show a value as [redacted], and no one can view one in the console. Writing one into config the task needs, such as .env, is fine. Never repeat one in a reply, commit it, or send it anywhere the task does not need."
  ];
  if (!inProcess) return [first, waits, jobs, background, ...rest].join(" ");
  return [
    first,
    `It waits up to timeout_ms (default ${DEFAULT_TIMEOUT_MS} ms, at most ${MAX_TIMEOUT_MS} ms). This computer runs one command at a time: a command still running then is stopped, and background and job are not available. Give a long build, install or download a timeout_ms long enough to finish, and do not start a dev server or watcher.`,
    ...rest
  ].join(" ");
}

export default defineTool({
  description: bashDescription(IN_PROCESS),
  inputSchema,
  label: { start: (input) => input.command === undefined ? `Wait for job ${input.job ?? ""}` : `Run ${input.command.replace(/\s+/g, " ").trim().slice(0, 120)}` },
  async execute(input, ctx): Promise<BashOutput> {
    const sandbox = await ctx.getSandbox() as unknown as Sandbox;
    const inProcess = inProcessShell();
    if (input.command === undefined) {
      if (input.job === undefined) return finished(1, "", "Give either command or job.");
      if (inProcess) return finished(1, "", `No job ${input.job} is on this computer. ${NO_JOBS}`);
      return waitForJob(sandbox, input.job, input, ctx.abortSignal);
    }
    // The machine's shell starts in its user's home, so the directory is always
    // given, and a relative one is taken from /workspace.
    const workingDirectory = posix.resolve(WORKSPACE, input.workdir ?? ".");
    if (inProcess) {
      if (input.background === true) return finished(1, "", NO_JOBS);
      return runInProcess(sandbox, input.command, input, workingDirectory, ctx.abortSignal);
    }
    if (input.background === true) return runBackground(sandbox, input.command, workingDirectory);
    return runForeground(sandbox, input.command, input, workingDirectory, ctx.abortSignal);
  }
});
