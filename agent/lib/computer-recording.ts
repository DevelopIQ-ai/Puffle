/**
 * A recording of a session computer screen, taken on the machine itself.
 *
 * A screenshot says where the desktop ended up, and for anything that moves,
 * an animation, a page loading, a simulation running, that is the one thing it
 * cannot say. So the desktop is captured as it happens, by the machine that has
 * the display, and handed back as one small video the chat can play. The X
 * display here is the same `:0` that noVNC shows in the console pane, so a
 * recording is exactly what a watcher would have seen.
 *
 * The bytes travel inside the turn, which is what keeps a recording durable and
 * replayable without a blob store, and it is also why the encode is deliberately
 * cheap: scaled down, a few frames a second, and capped in both length and size.
 */

import { randomUUID } from "node:crypto";

import { FFMPEG_INSTALL_SECONDS, ffmpegInstallScript } from "./session-ffmpeg";

/** Where the desktop lives, the same display x11vnc is pointed at. */
const DISPLAY = ":0";
/** What the browser is handed, and the one container both vp8 and vp9 sit in. */
export const RECORDING_MEDIA_TYPE = "video/webm";
export const MIN_RECORDING_SECONDS = 1;
/**
 * A recording is carried in the turn, so its length is bounded by what a
 * transcript can hold rather than by what ffmpeg could produce.
 */
export const MAX_RECORDING_SECONDS = 20;
/** Frames a second. Enough to read motion, few enough to encode in real time. */
const FRAME_RATE = 10;
/** The long edge of the video, so a 1920 wide desktop stops being 1920 wide. */
const WIDTH = 960;
/**
 * The ceiling on one recording's bytes. The transcript keeps every part of every
 * turn forever, and a chat is read again on every load, so a recording that does
 * not fit is refused with its size rather than silently making the chat heavy.
 */
export const MAX_RECORDING_BYTES = 6 * 1024 * 1024;
/**
 * Two turns in the same session can record at once. Each recording therefore
 * owns its own file: a shared name would have one capture delete, overwrite,
 * or download the other's video.
 */
function outputPath(): string {
  return `/tmp/puffle-recording-${randomUUID()}.webm`;
}
const LOG_PATH = "/tmp/puffle-recording.log";
/** Installing ffmpeg is a first-recording cost, and it stays on the session disk. */
const INSTALL_SECONDS = FFMPEG_INSTALL_SECONDS;

/** What recording needs from a computer, so a test can stand in for one. */
export interface RecordableComputer {
  readonly shell: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number
    ): Promise<{ exitCode: number }>;
  };
  readonly files: {
    downloadFile(remotePath: string): Promise<Buffer>;
  };
}

export interface Recording {
  readonly videoBase64: string;
  readonly mediaType: string;
  readonly seconds: number;
}

/**
 * The shell that records the display, as one script so the machine holds the
 * whole of it and the runtime waits once.
 *
 * ffmpeg is installed on demand rather than baked into the snapshot, the same
 * way chrome is: a computer that is never asked to record never pays for it, and
 * one that is asked keeps it on its own disk afterwards. `-y` and the leading
 * remove mean a recording that failed cannot be mistaken for the previous one,
 * which is the failure that would put a stale video in front of a user.
 */
export function recordingScript(seconds: number, output: string = outputPath()): string {
  return [
    "set -e",
    `rm -f ${output}`,
    ffmpegInstallScript(LOG_PATH),
    // x11grab reads the display's own size, and vp8 in realtime mode is the
    // encode a shared machine can afford while the desktop is still being used.
    // -nostdin matters: the machine runs this script from stdin, and an ffmpeg
    // that reads stdin eats the rest of the script, leaving the shell to run a
    // fragment of the last line and fail the recording that in fact worked.
    `DISPLAY=${DISPLAY} ffmpeg -nostdin -hide_banner -loglevel error -y -f x11grab` +
      ` -framerate ${FRAME_RATE} -i ${DISPLAY} -t ${seconds}` +
      ` -vf scale=${WIDTH}:-2 -c:v libvpx -deadline realtime -cpu-used 4 -b:v 600k` +
      ` -an ${output} >>${LOG_PATH} 2>&1`,
    `test -s ${output}`
  ].join("\n");
}

/** How long to wait on the machine: the recording, plus the encode, plus an install. */
export function recordingTimeoutSeconds(seconds: number): number {
  return INSTALL_SECONDS + seconds * 3;
}

/**
 * Records the desktop and brings the video back.
 *
 * A failure is thrown with what the machine did, because the caller is a tool
 * that turns it into something the model can read and retry differently: a
 * shorter recording, or a screenshot instead.
 */
export async function recordDesktop(
  sandbox: RecordableComputer,
  seconds: number
): Promise<Recording> {
  if (!Number.isInteger(seconds) || seconds < MIN_RECORDING_SECONDS || seconds > MAX_RECORDING_SECONDS) {
    throw new Error(
      `a recording is ${MIN_RECORDING_SECONDS} to ${MAX_RECORDING_SECONDS} whole seconds, got ${seconds}`
    );
  }
  const output = outputPath();
  const { exitCode } = await sandbox.shell.executeCommand(
    recordingScript(seconds, output),
    undefined,
    undefined,
    recordingTimeoutSeconds(seconds)
  );
  if (exitCode !== 0) {
    await sandbox.shell.executeCommand(`rm -f ${output}`);
    throw new Error(
      `the computer could not record its screen (exit ${exitCode}); ${LOG_PATH} on the machine says why`
    );
  }
  const video = await sandbox.files.downloadFile(output);
  // the machine keeps the desktop, not the recordings of it
  await sandbox.shell.executeCommand(`rm -f ${output}`);
  if (video.byteLength > MAX_RECORDING_BYTES) {
    throw new Error(
      `that recording is ${Math.round(video.byteLength / 1024)}KB, over the ` +
        `${Math.round(MAX_RECORDING_BYTES / 1024)}KB a chat can carry: record fewer seconds`
    );
  }
  return {
    mediaType: RECORDING_MEDIA_TYPE,
    seconds,
    videoBase64: video.toString("base64")
  };
}

/* ----------------------------------------------------------------------- *
 * Continuous capture with marks
 *
 * A bounded clip asks the model to guess when something worth seeing will
 * happen, then throws away everything outside that guess. A capture runs for
 * the whole stretch of work instead: the model drops a named mark at each
 * moment it knows matters, and stopping produces an edited video - marks play
 * at full speed with their label on screen, everything between them is
 * fast-forwarded. The model supplies the judgments; the edit is mechanical.
 *
 * The capture is a singleton per machine: one ffmpeg owns the display, and
 * the pid file is how a second `start` learns to refuse rather than corrupt
 * the take in flight. Marks and the start clock live on the machine's disk so
 * a later turn can mark and stop a capture an earlier turn started.
 * ----------------------------------------------------------------------- */

const CAPTURE_PATH = "/tmp/puffle-capture.webm";
const MARKS_PATH = "/tmp/puffle-capture.marks";
const CAPTURE_PID_PATH = "/tmp/puffle-capture.pid";
const CAPTURE_START_PATH = "/tmp/puffle-capture.start";
const CAPTURE_DURATION_PATH = "/tmp/puffle-capture.duration";
const MARK_RESULT_PATH = "/tmp/puffle-capture.lastmark";
const BITRATE_DIV_PATH = "/tmp/puffle-capture.bitdiv";

/** Seconds of a mark's window kept at full speed before and after the mark. */
const KEEP_BEFORE_SECONDS = 2.5;
const KEEP_AFTER_SECONDS = 3.5;
/** Context frames at the head and tail of every edited take. */
const EDGE_SECONDS = 1.5;
/** Speed a gap between marks plays at. */
const GAP_SPEED = 8;
/** Edited output is sized to stay inside the per-recording byte budget. */
const MAX_EDITED_SECONDS = 70;
const MARK_LABEL_MAX = 48;

export interface CaptureMark {
  readonly atSeconds: number;
  readonly label: string;
}

/**
 * A mark label ends up inside an ffmpeg drawtext filter and on screen in the
 * video, so it is cut to characters that survive both: no filter or quoting
 * punctuation, no control bytes, one line, bounded length.
 */
export function sanitizeMarkLabel(label: string): string {
  // a comma is a filter separator in a filtergraph, not text: it does not
  // survive into drawtext even quoted, so it is out along with the rest
  return label
    .replace(/\s+/g, " ")
    .replace(/[^\w .!?%+-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MARK_LABEL_MAX);
}

const FFMPEG_VIDEO = `-f x11grab -framerate ${FRAME_RATE} -i ${DISPLAY} -vf scale=${WIDTH}:-2 -c:v libvpx -deadline realtime -cpu-used 4 -b:v 600k -an`;

function ensureFfmpeg(): string {
  return [
    "if ! command -v ffmpeg >/dev/null 2>&1; then",
    `  DEBIAN_FRONTEND=noninteractive apt-get update >>${LOG_PATH} 2>&1`,
    `  DEBIAN_FRONTEND=noninteractive apt-get install -y ffmpeg >>${LOG_PATH} 2>&1`,
    "fi"
  ].join("\n");
}

/**
 * Starts a detached ffmpeg that owns the display until SIGINT. The launcher
 * returns as soon as the pid file is written; the encode continues between
 * tool calls the same way the desktop keeps moving between them. The pid is
 * the capture's ffmpeg itself (exec inside the wrapper), so kill -0 later is
 * the real process, not a dead wrapper.
 */
export function captureStartScript(): string {
  return [
    "set -e",
    ensureFfmpeg(),
    // the pid file is the durable guard; this lock serializes the
    // check-then-launch window so two racing turns cannot both pass it
    "exec 9>/tmp/puffle-capture.startlock",
    "flock 9",
    `if [ -s ${CAPTURE_PID_PATH} ] && kill -0 "$(cat ${CAPTURE_PID_PATH})" 2>/dev/null; then`,
    '  echo "a capture is already running" >&2; exit 1',
    "fi",
    `rm -f ${CAPTURE_PATH} ${MARKS_PATH} ${CAPTURE_PID_PATH} ${CAPTURE_START_PATH} ${CAPTURE_DURATION_PATH} ${MARK_RESULT_PATH} ${BITRATE_DIV_PATH}`,
    `date +%s > ${CAPTURE_START_PATH}`,
    // fd 9 is closed for the encoder: an inherited lock would be held for the
    // whole capture, making a second start hang on flock instead of refusing
    `nohup bash -c 'exec env DISPLAY=${DISPLAY} ffmpeg -nostdin -hide_banner -loglevel error -y ${FFMPEG_VIDEO} ${CAPTURE_PATH}' 9>&- >>${LOG_PATH} 2>&1 &`,
    `echo $! > ${CAPTURE_PID_PATH}`
  ].join("\n");
}

/**
 * A mark is a whole-second offset from the capture's start clock plus a
 * sanitized label. Appending under >> keeps marks ordered even if two turns
 * race, and the offset is also written to a side file so the caller can read
 * back where the mark landed without parsing the list.
 */
export function captureMarkScript(label: string): string {
  const safe = sanitizeMarkLabel(label) || "mark";
  const quoted = `'${safe.replace(/'/g, "")}'`;
  return [
    "set -e",
    `test -s ${CAPTURE_PID_PATH} && kill -0 "$(cat ${CAPTURE_PID_PATH})" 2>/dev/null`,
    `test -s ${CAPTURE_START_PATH}`,
    `offset=$(( $(date +%s) - $(cat ${CAPTURE_START_PATH}) ))`,
    `printf '%s %s\\n' "$offset" ${quoted} >> ${MARKS_PATH}`,
    `printf '%s' "$offset" > ${MARK_RESULT_PATH}`
  ].join("\n");
}

/**
 * Stops the encoder and probes the take. SIGINT (not SIGKILL) is what makes
 * ffmpeg write the webm trailer; a take killed dead is an unplayable file.
 * Marks and duration are left on disk for the caller to download, because the
 * edit's filter graph is built from them off-machine.
 */
export function captureStopScript(): string {
  return [
    "set -e",
    `if [ -s ${CAPTURE_PID_PATH} ]; then`,
    `  kill -INT "$(cat ${CAPTURE_PID_PATH})" 2>/dev/null || true`,
    "fi",
    "for i in $(seq 1 30); do",
    `  [ -s ${CAPTURE_PID_PATH} ] && kill -0 "$(cat ${CAPTURE_PID_PATH})" 2>/dev/null || break`,
    "  sleep 1",
    "done",
    `rm -f ${CAPTURE_PID_PATH}`,
    `touch ${MARKS_PATH}`,
    `test -s ${CAPTURE_PATH}`,
    `ffprobe -v error -show_entries format=duration -of csv=p=0 ${CAPTURE_PATH} | cut -d. -f1 > ${CAPTURE_DURATION_PATH}`,
    `test -s ${CAPTURE_DURATION_PATH}`
  ].join("\n");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Parses a marks file into (offset, label) pairs. Lines that do not parse are
 * dropped rather than failing the edit: a mark that was half-written when the
 * capture stopped is worth losing, not worth losing the video over.
 */
export function parseMarks(text: string): CaptureMark[] {
  const marks: CaptureMark[] = [];
  for (const line of text.split("\n")) {
    const match = /^(\d+)\s+(.+)$/.exec(line.trim());
    if (match === null) continue;
    const atSeconds = Number.parseInt(match[1], 10);
    const label = sanitizeMarkLabel(match[2]);
    if (label.length === 0) continue;
    // a retried mark call re-runs the whole script inside the same second and
    // appends the identical line; anything with a different offset is a real,
    // distinct moment even when the label repeats
    const retry = marks.some(m => m.atSeconds === atSeconds && m.label === label);
    if (!retry) marks.push({ atSeconds, label });
  }
  return marks.sort((a, b) => a.atSeconds - b.atSeconds);
}

interface EditSegment {
  readonly start: number;
  readonly end: number;
  readonly speed: number;
}

export interface EditPlan {
  /** ffmpeg -filter_complex_script body; ends in the labelled output pad. */
  readonly filterGraph: string;
  /** How long the edited video runs. */
  readonly outSeconds: number;
}

/**
 * Builds the filtergraph for a segment list. Every graph ends at the [x] pad
 * so the ffmpeg call can map one name regardless of shape: concat output is
 * [x] directly when there are no labels, else a drawtext chain per mark that
 * ends at [x].
 */
function buildGraph(segments: readonly EditSegment[], labels: { at: number; label: string }[]): string {
  const parts: string[] = [];
  const pads: string[] = [];
  segments.forEach((seg, i) => {
    const pad = `[s${i}]`;
    const setpts = seg.speed === 1 ? "setpts=PTS-STARTPTS" : `setpts=(PTS-STARTPTS)/${seg.speed}`;
    parts.push(`[0:v]trim=start=${seg.start}:end=${seg.end},${setpts}${pad}`);
    pads.push(pad);
  });
  if (labels.length === 0) {
    parts.push(`${pads.join("")}concat=n=${segments.length}:v=1:a=0[x]`);
    return parts.join(";\n");
  }
  parts.push(`${pads.join("")}concat=n=${segments.length}:v=1:a=0[c]`);
  let input = "[c]";
  labels.forEach((mark, i) => {
    const out = i === labels.length - 1 ? "[x]" : `[d${i}]`;
    // the label shows from the mark's position in edited time for the rest of
    // its keep window
    const until = (mark.at + KEEP_AFTER_SECONDS).toFixed(1);
    parts.push(
      `${input}drawtext=text=${mark.label}:x=10:y=h-30:fontsize=18:fontcolor=white:` +
        `box=1:boxcolor=black@0.55:boxborderw=6:enable='between(t,${mark.at.toFixed(1)},${until})'${out}`
    );
    input = out;
  });
  return parts.join(";\n");
}

/**
 * Turns a take's duration and its marks into an ffmpeg edit: each mark keeps a
 * window at full speed, the first and last moment of the take are always kept
 * for context, and everything else plays at gap speed. When even that runs
 * long the gaps accelerate further, and a take with no marks at all becomes a
 * uniform timelapse sized to the byte budget.
 */
export function planEdit(durationSeconds: number, marks: readonly CaptureMark[]): EditPlan {
  const duration = Math.max(0, durationSeconds);
  // a mark lands by wall clock and the take is a hair shorter (encoder start
  // lag); one past the end still gets its moment, just at the last frame
  const clampedMarks = marks.map(m => ({
    atSeconds: Math.max(0, Math.min(m.atSeconds, Math.max(0, duration - 0.1))),
    label: m.label
  }));
  const timelapse = () => {
    const speed = Math.max(1, Math.ceil(duration / MAX_EDITED_SECONDS));
    return {
      filterGraph: buildGraph(
        [{ start: 0, end: duration, speed }],
        clampedMarks.map(m => ({ at: m.atSeconds / speed, label: m.label }))
      ),
      outSeconds: Math.ceil(duration / speed)
    };
  };
  if (clampedMarks.length === 0) return timelapse();

  // windows merge: a mark inside a kept stretch adds a label, not a new window
  const windows: { start: number; end: number; mark: CaptureMark }[] = [];
  const push = (start: number, end: number, mark: CaptureMark) => {
    const clamped = { start: Math.max(0, start), end: Math.min(duration, end), mark };
    const last = windows.at(-1);
    if (last !== undefined && clamped.start <= last.end) {
      windows[windows.length - 1] = { ...last, end: Math.max(last.end, clamped.end) };
    } else {
      windows.push(clamped);
    }
  };
  for (const mark of clampedMarks) {
    push(mark.atSeconds - KEEP_BEFORE_SECONDS, mark.atSeconds + KEEP_AFTER_SECONDS, mark);
  }
  // the head and tail of the take are context nobody marked
  const edges: { start: number; end: number }[] = [
    { start: 0, end: Math.min(EDGE_SECONDS, duration) },
    { start: Math.max(0, duration - EDGE_SECONDS), end: duration }
  ];
  for (const edge of edges) {
    const overlapping = windows.find(w => edge.start < w.end && edge.end > w.start);
    if (overlapping === undefined) windows.push({ ...edge, mark: { atSeconds: edge.start, label: "" } });
  }
  windows.sort((a, b) => a.start - b.start);

  const ordered: EditSegment[] = [];
  let cursor = 0;
  for (const win of windows) {
    if (win.start > cursor) ordered.push({ start: cursor, end: win.start, speed: GAP_SPEED });
    ordered.push({ start: win.start, end: win.end, speed: 1 });
    cursor = win.end;
  }
  if (cursor < duration) ordered.push({ start: cursor, end: duration, speed: GAP_SPEED });

  // over the duration budget, gaps accelerate before the structure gives up
  // and the take becomes a uniform timelapse
  let segments = ordered.filter(s => s.end > s.start);
  const totalAt = (segs: readonly EditSegment[]) =>
    segs.reduce((sum, s) => sum + (s.end - s.start) / s.speed, 0);
  if (totalAt(segments) > MAX_EDITED_SECONDS) {
    for (const faster of [16, 32]) {
      segments = ordered.map(seg => (seg.speed === 1 ? seg : { ...seg, speed: faster }));
      if (totalAt(segments) <= MAX_EDITED_SECONDS) break;
    }
  }
  if (totalAt(segments) > MAX_EDITED_SECONDS) {
    // marks too dense to keep separately still keep their labels on the
    // timelapse; only the full-speed windows are given up
    return timelapse();
  }

  // label positions are in edited time, so they are computed from the final
  // segment speeds, not the un-accelerated plan. Every mark keeps its own
  // label even when marks share a merged keep window.
  let outCursor = 0;
  const keepStartToOut = new Map<number, number>();
  for (const seg of segments) {
    if (seg.speed === 1) keepStartToOut.set(seg.start, outCursor);
    outCursor += (seg.end - seg.start) / seg.speed;
  }
  const labelled = clampedMarks
    .map(mark => {
      const win = windows.find(w => mark.atSeconds >= w.start && mark.atSeconds <= w.end);
      const winOut = win === undefined ? undefined : keepStartToOut.get(win.start);
      if (win === undefined || winOut === undefined) return null;
      return { at: winOut + (mark.atSeconds - win.start), label: mark.label };
    })
    .filter((m): m is { at: number; label: string } => m !== null);
  return { filterGraph: buildGraph(segments, labelled), outSeconds: Math.ceil(outCursor) };
}

/**
 * The bitrate the edit encodes at, sized so the longest possible output fits
 * the byte budget with headroom: seconds * bitrate is the file, and a second
 * of margin covers the container overhead the video budget does not model.
 */
export function editBitrate(outSeconds: number): number {
  const fits = Math.floor((MAX_RECORDING_BYTES - 500_000) / Math.max(1, outSeconds)) * 8;
  return Math.max(200_000, Math.min(600_000, fits));
}

/**
 * Runs the edit on the machine: the plan arrives as a filter script so no
 * quoting survives the trip through a shell, and drawtext labels the marked
 * moments when the build of ffmpeg has it (every stock debian one does; the
 * fallback is the same video without text, the concat output re-padded to
 * [x] so the map still finds a stream).
 */
export function captureEditScript(filterGraph: string, output: string, videoBitrate: number): string {
  // vp8 treats -b:v as a target, not a ceiling: high-motion takes overshoot
  // it. The encode retries at half the bitrate until the file fits the budget.
  // A failed stop doubles the persisted divisor, so every retried stop starts
  // lower than the last instead of repeating the same attempts.
  const encode =
    `ffmpeg -nostdin -hide_banner -loglevel error -y -i ${CAPTURE_PATH}` +
    ` -filter_complex_script /tmp/puffle-filter.txt -map "[x]" -c:v libvpx` +
    ` -deadline realtime -cpu-used 4 -b:v $bitrate -an ${output} >>${LOG_PATH} 2>&1`;
  return [
    "set -e",
    `cat > /tmp/puffle-filter.txt <<'PUFFLE_FILTER_EOF'`,
    filterGraph,
    "PUFFLE_FILTER_EOF",
    `if ! ffmpeg -hide_banner -filters 2>/dev/null | grep -qw drawtext; then`,
    `  sed -i -e '/drawtext/d' -e 's/\\[c\\]/[x]/' /tmp/puffle-filter.txt`,
    "fi",
    `div=1; [ -f ${BITRATE_DIV_PATH} ] && div=$(cat ${BITRATE_DIV_PATH})`,
    `bitrate=$(( ${videoBitrate} / div ))`,
    `[ "$bitrate" -lt 30000 ] && bitrate=30000`,
    `for attempt in 1 2 3; do`,
    `  ${encode}`,
    `  size=$(stat -c%s ${output})`,
    `  [ "$size" -le ${MAX_RECORDING_BYTES} ] && { rm -f ${BITRATE_DIV_PATH}; break; }`,
    `  bitrate=$((bitrate / 2))`,
    `  [ $attempt -eq 3 ] && {` +
      ` echo $((div * 2)) > ${BITRATE_DIV_PATH};` +
      ` echo "edit is ${'$'}size bytes, over ${MAX_RECORDING_BYTES}" >&2; exit 1; }`,
    "done",
    `test -s ${output}`
  ].join("\n");
}

/** Stops the running capture, cuts it around its marks, and brings the edit back. */
export async function finishCapture(sandbox: RecordableComputer): Promise<Recording & { marks: number }> {
  const stopped = await sandbox.shell.executeCommand(captureStopScript(), undefined, undefined, 90);
  if (stopped.exitCode !== 0) {
    throw new Error("the computer could not stop its recording; no capture is running or the video never finalized");
  }
  const [marksText, durationText] = await Promise.all([
    sandbox.files.downloadFile(MARKS_PATH).catch(() => Buffer.alloc(0)),
    sandbox.files.downloadFile(CAPTURE_DURATION_PATH)
  ]);
  const duration = Number.parseFloat(durationText.toString().trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error("the recording produced no playable video");
  }
  const marks = parseMarks(marksText.toString());
  const plan = planEdit(duration, marks);
  const output = outputPath();
  const edited = await sandbox.shell.executeCommand(
    captureEditScript(plan.filterGraph, output, editBitrate(plan.outSeconds)),
    undefined,
    undefined,
    recordingTimeoutSeconds(Math.ceil(duration))
  );
  if (edited.exitCode !== 0) {
    // the take survives a failed edit: only the partial output goes, so a
    // retried stop gets another shot at the same capture and marks
    await sandbox.shell.executeCommand(`rm -f ${output}`);
    throw new Error(
      `the computer could not edit its recording (exit ${edited.exitCode}); ` +
        `${LOG_PATH} on the machine says why, and stopping again retries the edit`
    );
  }
  const video = await sandbox.files.downloadFile(output);
  if (video.byteLength > MAX_RECORDING_BYTES) {
    // checked before cleanup: a take that still will not fit stays on the
    // machine with its marks, so a retried stop can try the edit again
    throw new Error(
      `the edited recording is ${Math.round(video.byteLength / 1024)}KB, over the ` +
        `${Math.round(MAX_RECORDING_BYTES / 1024)}KB a chat can carry; stopping again retries at a lower bitrate`
    );
  }
  await sandbox.shell.executeCommand(
    `rm -f ${output} ${CAPTURE_PATH} ${MARKS_PATH} ${CAPTURE_START_PATH} ${CAPTURE_DURATION_PATH} ${MARK_RESULT_PATH} ${BITRATE_DIV_PATH}`
  );
  return {
    mediaType: RECORDING_MEDIA_TYPE,
    seconds: plan.outSeconds,
    marks: marks.length,
    videoBase64: video.toString("base64")
  };
}

/** Starts the machine's continuous capture. Fails cleanly if one is running. */
export async function startCapture(sandbox: RecordableComputer): Promise<void> {
  const { exitCode } = await sandbox.shell.executeCommand(captureStartScript(), undefined, undefined, INSTALL_SECONDS);
  if (exitCode !== 0) {
    throw new Error("the computer could not start recording; a capture may already be running");
  }
}

/** Timestamps a moment in the running capture; returns where it landed. */
export async function markCapture(sandbox: RecordableComputer, label: string): Promise<number> {
  const { exitCode } = await sandbox.shell.executeCommand(captureMarkScript(label), undefined, undefined, 15);
  if (exitCode !== 0) {
    throw new Error("no recording is running to mark; start one first");
  }
  const at = await sandbox.files.downloadFile(MARK_RESULT_PATH);
  return Number.parseFloat(at.toString().trim());
}
