/**
 * Shell command shapes for the bash tool. Each command runs in its own process
 * group, so a timeout can stop everything it started, and a background command
 * keeps running after the call returns with its output in a log file.
 */

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 300_000;
export const JOBS_DIRECTORY = "/tmp/puffle-jobs";

const MAX_OUTPUT_LINES = 2_000;
const MAX_OUTPUT_BYTES = 51_200;
const MAX_LINE_LENGTH = 2_000;

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/** The requested wait, in milliseconds, within the supported range. */
export function effectiveTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(timeoutMs), 1_000), MAX_TIMEOUT_MS);
}

export function jobPaths(jobId: string) {
  return {
    pid: `${JOBS_DIRECTORY}/${jobId}.pid`,
    log: `${JOBS_DIRECTORY}/${jobId}.log`,
    err: `${JOBS_DIRECTORY}/${jobId}.err`,
    exit: `${JOBS_DIRECTORY}/${jobId}.exit`
  };
}

/** Job ids the tool hands out: 8 hex characters. */
export const JOB_ID_PATTERN = /^[0-9a-f]{8}$/;

/** Marks the line a background start writes when its job has already ended. */
export const JOB_EXITED_MARKER = "__puffle_job_exited__";

/** How much of each output file a wait reads back; the tail is truncated again after. */
const REPORT_TAIL_BYTES = 204_800;

/**
 * A foreground command. It starts detached in its own process group, writing
 * stdout, stderr and its exit code to the job's files, and the call then waits
 * for that exit code. A command still running when the wait ends is therefore
 * left running as a job, not stopped and its work lost, and a stop still
 * reaches everything it started.
 */
export function foregroundCommand(command: string, jobId: string, timeoutMs: number, marker: string): string {
  const { pid, log, err, exit } = jobPaths(jobId);
  const inner = `echo $$ > ${shellQuote(pid)}; bash -c ${shellQuote(command)} > ${shellQuote(log)} 2> ${shellQuote(err)} < /dev/null; echo $? > ${shellQuote(exit)}`;
  // Without setsid the command still runs; a stop then reaches only its shell and children.
  const detach = `if command -v setsid >/dev/null 2>&1; then setsid bash -c ${shellQuote(inner)}; else nohup bash -c ${shellQuote(inner)}; fi`;
  const start = `mkdir -p ${JOBS_DIRECTORY} && rm -f ${shellQuote(pid)} ${shellQuote(log)} ${shellQuote(err)} ${shellQuote(exit)} && ( ${detach} > /dev/null 2>&1 < /dev/null & )`;
  return `${start} && { ${waitCommand(jobId, timeoutMs, marker, { cleanup: true })}; }`;
}

/** Polls a job waits before deciding a job whose pid was never written does not exist. */
const STARTUP_POLLS = 20;

/**
 * Waits up to timeoutMs for a job to end, polling every 100 ms so the call
 * returns as soon as it does, then reports the job's state, the size of each
 * output file and the tail of each between marker lines. A job whose process
 * is gone without an exit code was stopped, and one with no pid after the
 * startup polls does not exist on this computer. With cleanup, the files of a
 * job that ended are removed once reported.
 */
export function waitCommand(jobId: string, timeoutMs: number, marker: string, options: { cleanup?: boolean } = {}): string {
  const { pid, log, err, exit } = jobPaths(jobId);
  const waitMs = Math.max(1, Math.ceil(timeoutMs));
  const alive = `kill -0 "$(cat ${shellQuote(pid)})" 2>/dev/null`;
  const wait = [
    // The deadline is read from the clock, so the work each poll does cannot stretch the wait.
    `i=0; end=$(( $(date +%s%3N) + ${waitMs} )); while [ ! -s ${shellQuote(exit)} ] && [ "$(date +%s%3N)" -lt "$end" ]; do`,
    `if [ -s ${shellQuote(pid)} ]; then ${alive} || break; elif [ "$i" -ge ${STARTUP_POLLS} ]; then break; fi;`,
    `sleep 0.1; i=$((i+1)); done`
  ].join(" ");
  const state = `if [ -s ${shellQuote(exit)} ]; then cat ${shellQuote(exit)}; elif [ -s ${shellQuote(pid)} ] && ${alive}; then echo running; elif [ -s ${shellQuote(pid)} ]; then echo stopped; else echo missing; fi`;
  const size = (file: string) => `$(stat -c %s ${shellQuote(file)} 2>/dev/null || echo 0)`;
  const report = [
    `s="$(${state})"`,
    `printf '%s status %s %s %s\\n' ${shellQuote(marker)} "$s" "${size(log)}" "${size(err)}"`,
    `printf '%s out\\n' ${shellQuote(marker)}`,
    `tail -c ${REPORT_TAIL_BYTES} ${shellQuote(log)} 2>/dev/null`,
    `printf '\\n%s err\\n' ${shellQuote(marker)}`,
    `tail -c ${REPORT_TAIL_BYTES} ${shellQuote(err)} 2>/dev/null`
  ];
  // Only the state just reported decides, so a job that ends while the report is read keeps its files.
  if (options.cleanup === true) report.push(`case "$s" in running|stopped|missing) ;; *) rm -f ${shellQuote(pid)} ${shellQuote(log)} ${shellQuote(err)} ${shellQuote(exit)};; esac`);
  return `${wait}; ${report.join("; ")}; true`;
}

export type JobReport = { status: number | "running" | "stopped" | "missing"; stdout: string; stderr: string; truncated: boolean; stdoutBytes: number; stderrBytes: number };

/** Reads a wait's report. Null means the wait never reported, such as a launch that failed. */
export function parseJobReport(output: string, marker: string): JobReport | null {
  const statusLine = `${marker} status `;
  const outLine = `\n${marker} out\n`;
  const errLine = `\n${marker} err\n`;
  const statusAt = output.indexOf(statusLine);
  if (statusAt === -1) return null;
  const outAt = output.indexOf(outLine, statusAt);
  const errAt = outAt === -1 ? -1 : output.indexOf(errLine, outAt + outLine.length);
  if (outAt === -1 || errAt === -1) return null;
  const [raw = "", ...sizes] = output.slice(statusAt + statusLine.length, outAt).trim().split(/\s+/);
  const status = raw === "missing" || raw === "stopped" ? raw : /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : "running";
  const [stdoutBytes, stderrBytes] = [Number(sizes[0]) || 0, Number(sizes[1]) || 0];
  const truncated = stdoutBytes > REPORT_TAIL_BYTES || stderrBytes > REPORT_TAIL_BYTES;
  return { status, stdout: output.slice(outAt + outLine.length, errAt), stderr: output.slice(errAt + errLine.length), truncated, stdoutBytes, stderrBytes };
}

/**
 * A background command. It leaves the call at once and writes its output to a
 * log file. The job records its own exit code when it ends, so a job that has
 * already ended by the time the start returns is reported with that code
 * rather than as running. The job's shell stays the group leader, so a stop
 * still reaches everything it started.
 */
export function backgroundCommand(command: string, jobId: string): string {
  const { pid, log, exit } = jobPaths(jobId);
  const inner = `echo $$ > ${shellQuote(pid)}; bash -c ${shellQuote(command)}; echo $? > ${shellQuote(exit)}`;
  const detach = `if command -v setsid >/dev/null 2>&1; then setsid bash -c ${shellQuote(inner)}; else nohup bash -c ${shellQuote(inner)}; fi`;
  const report = `if [ -s ${shellQuote(exit)} ]; then printf '\\n${JOB_EXITED_MARKER} %s\\n' "$(cat ${shellQuote(exit)})"; fi`;
  // The launch steps stay chained, so a launch that failed keeps its nonzero exit
  // code. The detached child's own failures, such as a log that cannot be
  // opened, never reach this shell, so the job's first step, writing its pid,
  // is the proof it started: without it the start fails.
  const started = `[ -s ${shellQuote(pid)} ]`;
  const notStarted = `{ tail -c 4000 ${shellQuote(log)} 2>/dev/null; echo "The background job did not start." >&2; false; }`;
  return `mkdir -p ${JOBS_DIRECTORY} && rm -f ${shellQuote(pid)} ${shellQuote(exit)} && ( ${detach} > ${shellQuote(log)} 2>&1 < /dev/null & ) && sleep 3 && if ${started}; then tail -c 4000 ${shellQuote(log)}; ${report}; else ${notStarted}; fi`;
}

/**
 * Splits a background start's output into the job's log and, when the job had
 * already ended, its exit code. Null means it is still running.
 */
export function backgroundStatus(stdout: string): { log: string; exitCode: number | null } {
  const at = stdout.lastIndexOf(`\n${JOB_EXITED_MARKER} `);
  if (at === -1) return { log: stdout, exitCode: null };
  const code = Number.parseInt(stdout.slice(at + JOB_EXITED_MARKER.length + 2).trim(), 10);
  return { log: stdout.slice(0, at), exitCode: Number.isInteger(code) ? code : null };
}

/** Stops a job's whole process group: TERM first, KILL for anything left. */
export function stopCommand(jobId: string): string {
  const { pid } = jobPaths(jobId);
  // The group exists when setsid started the job; otherwise stop the job and its children.
  const signal = (name: string) => `{ kill -${name} -- -"$p" 2>/dev/null || { pkill -${name} -P "$p" 2>/dev/null; kill -${name} "$p" 2>/dev/null; }; }`;
  return `p=$(cat ${shellQuote(pid)} 2>/dev/null) && [ -n "$p" ] && { ${signal("TERM")}; sleep 2; ${signal("KILL")}; true; }`;
}

/**
 * The same stop, detached from the call that starts it. After a turn is
 * cancelled, eve aborts every sandbox call it makes, so the stop must keep
 * going even if its own command is cut off the moment it starts.
 */
export function detachedStopCommand(jobId: string): string {
  const stop = stopCommand(jobId);
  return `( if command -v setsid >/dev/null 2>&1; then setsid nohup bash -c ${shellQuote(stop)}; else nohup bash -c ${shellQuote(stop)}; fi > /dev/null 2>&1 < /dev/null & )`;
}

/**
 * Keeps the end of long output, like the built-in bash tool did. fullBytes is
 * the size of the whole output when text is only its tail, so the notice does
 * not count the lines of a tail as if they were all the output. Only the report
 * limit cuts the tail: text shorter than fullBytes for another reason, such as a
 * secret shown as [redacted], is not cut.
 */
export function truncateTail(text: string, fullBytes?: number): { output: string; truncated: boolean } {
  const lines = text.split("\n");
  const total = lines.length > 0 && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  const kept: string[] = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0 && kept.length < MAX_OUTPUT_LINES; index -= 1) {
    const raw = lines[index] ?? "";
    const line = raw.length <= MAX_LINE_LENGTH ? raw : `${raw.slice(0, MAX_LINE_LENGTH)} [truncated]`;
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (bytes + size > MAX_OUTPUT_BYTES && kept.length > 0) break;
    kept.push(line);
    bytes += size;
  }
  kept.reverse();
  const cut = fullBytes !== undefined && fullBytes > REPORT_TAIL_BYTES;
  const truncated = cut || kept.length < total;
  const output = kept.join("\n");
  const notice = cut
    ? `[output truncated: showing last ${kept.length} lines of ${fullBytes} bytes]`
    : `[output truncated: showing last ${kept.length} of ${total} lines]`;
  return { output: truncated ? `${notice}\n${output}` : output, truncated };
}
