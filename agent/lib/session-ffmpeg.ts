/**
 * Shared ffmpeg support for session computers.
 *
 * ffmpeg is installed on demand because it is heavy and most sessions never
 * touch media. Every consumer gets the same guarded install stanza and a
 * bounded runner so a hung probe or extraction cannot stall a turn forever.
 * The install budget is deliberately separate from the work timeout: a first
 * call may spend minutes in apt while a probe or frame pass should take
 * seconds.
 */

/** A computer that can run a bounded shell command, the shape eve sandboxes share. */
export interface CommandComputer {
  run(input: {
    command: string;
    env?: Record<string, string>;
    abortSignal?: AbortSignal;
  }): PromiseLike<{ exitCode: number; stdout: string; stderr: string }>;
}

export const FFMPEG_INSTALL_SECONDS = 240;
export const FFMPEG_INSTALL_LOG_PATH = "/tmp/puffle-ffmpeg-install.log";

export class CommandRunError extends Error {
  constructor(
    readonly detail: string,
    readonly exitCode: number
  ) {
    super(`command failed (${exitCode}): ${detail}`);
    this.name = "CommandRunError";
  }
}

export class CommandTimeoutError extends Error {
  constructor(readonly seconds: number) {
    super(`command timed out after ${seconds}s`);
    this.name = "CommandTimeoutError";
  }
}

function describeFailure(stderr: string, stdout: string): string {
  const detail = stderr.trim() || stdout.trim();
  return detail.length > 300 ? `${detail.slice(0, 300)}...` : detail;
}

/**
 * Runs `command` on the computer, failing on non-zero exits and aborting once
 * `timeoutSeconds` elapses. `env` carries paths so user-derived filenames never
 * appear inside the shell text.
 */
export async function runComputerCommand(
  computer: CommandComputer,
  command: string,
  options: { timeoutSeconds: number; env?: Record<string, string> }
): Promise<{ stdout: string; stderr: string }> {
  let result;
  try {
    result = await computer.run({
      command,
      env: options.env,
      abortSignal: AbortSignal.timeout(options.timeoutSeconds * 1000)
    });
  } catch (cause) {
    if (cause instanceof Error && /abort|timeout/i.test(`${cause.name} ${cause.message}`)) {
      throw new CommandTimeoutError(options.timeoutSeconds);
    }
    throw cause;
  }
  if (result.exitCode !== 0) {
    throw new CommandRunError(describeFailure(result.stderr, result.stdout), result.exitCode);
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Guarded install stanza: checks for ffmpeg first so repeat calls cost one
 * `command -v`, logs apt output to `logPath`, and fails the script (set -e
 * callers) if apt cannot deliver the binary.
 */
export function ffmpegInstallScript(logPath = FFMPEG_INSTALL_LOG_PATH): string {
  return [
    "if ! command -v ffmpeg >/dev/null 2>&1; then",
    `  DEBIAN_FRONTEND=noninteractive apt-get update >> ${logPath} 2>&1`,
    `  DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg >> ${logPath} 2>&1`,
    "fi",
    "command -v ffmpeg >/dev/null 2>&1"
  ].join("\n");
}

/** Installs ffmpeg if missing, bounded by the dedicated install budget. */
export async function ensureFfmpeg(computer: CommandComputer): Promise<void> {
  await runComputerCommand(computer, `set -e\n${ffmpegInstallScript()}`, {
    timeoutSeconds: FFMPEG_INSTALL_SECONDS
  });
}
