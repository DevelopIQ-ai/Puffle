/**
 * Probing and frame extraction for uploaded chat videos, run on the session
 * computer where the verified attachment copy already lives.
 *
 * The general attachment pipeline owns upload, admission, verified copies and
 * byte integrity; this module owns the cheap part afterwards: asking ffprobe
 * what the container holds, refusing videos outside the upload contract, and
 * turning the video into a small set of JPEG frames a vision model can read.
 * Frames are written under `attachments/.video-frames/<digest>/` so a second
 * question about the same upload reuses them for free. Audio detection is
 * reported honestly; transcription is a separate capability and this module
 * never pretends a transcript covers what was seen.
 */

import {
  CommandRunError,
  CommandTimeoutError,
  ensureFfmpeg,
  runComputerCommand,
  type CommandComputer
} from "./session-ffmpeg.ts";

/** Media types video understanding accepts, matching the playback surface. */
export const VIDEO_MEDIA_TYPES = new Set(["video/mp4", "video/webm"] as const);
export type VideoMediaType = "video/mp4" | "video/webm";

/** A short clip, matching the plan: long enough for a demo, small enough to sample cheaply. */
export const MAX_VIDEO_SECONDS = 120;
export const MIN_VIDEO_FRAMES = 4;
export const MAX_VIDEO_FRAMES = 12;
/** Longest frame edge in pixels, small enough for vision input budgets. */
export const VIDEO_FRAME_LONG_EDGE = 768;
/** One frame never exceeds this; a larger one is re-encoded tighter once, then dropped. */
export const VIDEO_FRAME_MAX_BYTES = 512 * 1024;
/** Extraction/probe budget; ffmpeg install carries its own budget in session-ffmpeg. */
export const VIDEO_EXTRACT_SECONDS = 60;
/** Bump when probe parsing, frame sizing or wording changes so stale analyses do not leak forward. */
export const VIDEO_ANALYSIS_VERSION = "chat-video-v1";

/** What this module needs of a session computer beyond CommandComputer's runner. */
export interface VideoComputer extends CommandComputer {
  readBinaryFile(options: { path: string }): PromiseLike<Uint8Array | null>;
  resolvePath(path: string): string;
}

export type ChatVideoErrorCode =
  | "attachment_missing"
  | "video_unreadable"
  | "video_unsupported"
  | "video_too_long"
  | "no_video_stream"
  | "invalid_time"
  | "video_timeout";

export class ChatVideoError extends Error {
  constructor(readonly code: ChatVideoErrorCode, message: string) {
    super(message);
    this.name = "ChatVideoError";
  }
}

export interface VideoProbe {
  readonly mediaType: VideoMediaType;
  readonly durationSeconds: number;
  readonly hasAudio: boolean;
}

export interface VideoFrame {
  readonly atSeconds: number;
  readonly bytes: Uint8Array;
}

interface FfprobeStream {
  readonly codec_type?: string;
}

interface FfprobeOutput {
  readonly format?: { readonly format_name?: string; readonly duration?: string };
  readonly streams?: readonly FfprobeStream[];
}

function containerMediaType(formatName: string): VideoMediaType | null {
  const names = formatName.toLowerCase().split(",");
  if (names.some((name) => name === "mp4" || name === "mov" || name === "m4a")) return "video/mp4";
  if (names.some((name) => name === "webm" || name === "matroska")) return "video/webm";
  return null;
}

function parseProbe(stdout: string): VideoProbe {
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch {
    throw new ChatVideoError("video_unreadable", "ffprobe could not read this file as a video.");
  }
  const mediaType = containerMediaType(parsed.format?.format_name ?? "");
  if (mediaType === null) {
    throw new ChatVideoError(
      "video_unsupported",
      "Only MP4 and WebM videos are supported. Convert the file and upload it again."
    );
  }
  const durationSeconds = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new ChatVideoError("video_unreadable", "The video has no readable duration; the file may be corrupt.");
  }
  if (durationSeconds > MAX_VIDEO_SECONDS + 0.5) {
    throw new ChatVideoError(
      "video_too_long",
      `Videos can be at most ${MAX_VIDEO_SECONDS / 60} minutes; this one is ${Math.ceil(durationSeconds)} seconds.`
    );
  }
  const streams = parsed.streams ?? [];
  if (!streams.some((stream) => stream.codec_type === "video")) {
    throw new ChatVideoError("no_video_stream", "This file has no video track to inspect.");
  }
  return {
    mediaType,
    durationSeconds,
    hasAudio: streams.some((stream) => stream.codec_type === "audio")
  };
}

/**
 * Probes the upload with ffprobe. The path never enters the shell text; it
 * travels as an env var so a crafted filename cannot break out of the quoting.
 * A `test -s` ahead of ffprobe splits "file gone" from "file unreadable".
 */
export async function probeVideo(computer: VideoComputer, relativePath: string): Promise<VideoProbe> {
  const videoPath = computer.resolvePath(relativePath);
  const command = [
    `test -s "$PUFFLE_VIDEO_PATH" || { echo missing >&2; exit 3; }`,
    `ffprobe -v error -print_format json -show_format -show_streams "$PUFFLE_VIDEO_PATH"`
  ].join("\n");
  try {
    const { stdout } = await runComputerCommand(computer, command, {
      timeoutSeconds: VIDEO_EXTRACT_SECONDS,
      env: { PUFFLE_VIDEO_PATH: videoPath }
    });
    return parseProbe(stdout);
  } catch (cause) {
    if (cause instanceof CommandTimeoutError) {
      throw new ChatVideoError("video_timeout", "Probing the video timed out; the file may be corrupt.");
    }
    if (cause instanceof CommandRunError) {
      throw new ChatVideoError(
        cause.exitCode === 3 ? "attachment_missing" : "video_unreadable",
        cause.exitCode === 3
          ? "The video file is not on this computer anymore; send it again."
          : "The file could not be read as a video; it may be corrupt."
      );
    }
    throw cause;
  }
}

/** Evenly spaced sample times: the centers of `count` equal slices of the video. */
export function videoFrameTimes(durationSeconds: number): number[] {
  const count = Math.min(MAX_VIDEO_FRAMES, Math.max(MIN_VIDEO_FRAMES, Math.ceil(durationSeconds / 5)));
  return Array.from({ length: count }, (_, index) => {
    const at = ((index + 0.5) * durationSeconds) / count;
    return Math.round(at * 1000) / 1000;
  });
}

const scaleFilter = (edge: number) => `scale=w=${edge}:h=${edge}:force_original_aspect_ratio=decrease`;

const frameName = (index: number) => `frame_${String(index).padStart(3, "0")}.jpg`;

/**
 * One pass over the requested times. The `.done` marker means a later call can
 * read the directory without re-running ffmpeg; it is only written once at
 * least one frame exists, so a fully failed pass can be retried.
 */
function frameScript(framesDir: string, times: readonly number[], edge: number): string {
  const extractions = times.map((at, index) =>
    `ffmpeg -nostdin -hide_banner -loglevel error -y -ss ${at.toFixed(3)}` +
    ` -i "$PUFFLE_VIDEO_PATH" -frames:v 1 -vf "${scaleFilter(edge)}" -q:v 4` +
    ` "${framesDir}/${frameName(index)}" || rm -f "${framesDir}/${frameName(index)}"`
  );
  return [
    "set -e",
    `test -f "${framesDir}/.done" && exit 0 || true`,
    `mkdir -p "${framesDir}"`,
    ...extractions,
    `ls "${framesDir}"/frame_*.jpg >/dev/null 2>&1 || exit 4`,
    `echo done > "${framesDir}/.done"`
  ].join("\n");
}

async function readFrame(computer: VideoComputer, path: string): Promise<Uint8Array | null> {
  const bytes = await computer.readBinaryFile({ path });
  if (bytes === null || bytes.byteLength === 0) return null;
  return bytes;
}

/**
 * Extracts one JPEG per requested time into `framesDir` (sandbox-relative) and
 * reads them back. A frame larger than the byte cap is re-encoded once at a
 * smaller edge, then dropped rather than silently sent over budget.
 */
export async function extractFrames(
  computer: VideoComputer,
  relativePath: string,
  times: readonly number[],
  framesDir: string
): Promise<{ frames: VideoFrame[]; reused: boolean }> {
  const videoPath = computer.resolvePath(relativePath);
  const resolvedDir = computer.resolvePath(framesDir);
  const reused = (await computer.readBinaryFile({ path: `${resolvedDir}/.done` })) !== null;
  const run = async (edge: number) => {
    try {
      await runComputerCommand(computer, frameScript(resolvedDir, times, edge), {
        timeoutSeconds: VIDEO_EXTRACT_SECONDS,
        env: { PUFFLE_VIDEO_PATH: videoPath }
      });
    } catch (cause) {
      if (cause instanceof CommandTimeoutError) {
        throw new ChatVideoError("video_timeout", "Extracting video frames timed out.");
      }
      throw cause;
    }
  };
  if (!reused) await run(VIDEO_FRAME_LONG_EDGE);
  const frames: VideoFrame[] = [];
  let retightened = false;
  for (const [index, atSeconds] of times.entries()) {
    const path = `${resolvedDir}/${frameName(index)}`;
    let bytes = await readFrame(computer, path);
    if (bytes !== null && bytes.byteLength > VIDEO_FRAME_MAX_BYTES && !retightened) {
      retightened = true;
      await run(480);
      bytes = await readFrame(computer, path);
    }
    if (bytes === null || bytes.byteLength > VIDEO_FRAME_MAX_BYTES) continue;
    frames.push({ atSeconds, bytes });
  }
  return { frames, reused };
}

/**
 * A single frame near `atSeconds`, for "what happens at 0:37?" follow-ups. The
 * frame lands in a digest+timestamp-keyed subdirectory of the frame cache, so
 * asking about the same moment twice reuses it instead of leaking a fresh
 * temp directory per call.
 */
export async function extractFrameAt(
  computer: VideoComputer,
  relativePath: string,
  atSeconds: number,
  durationSeconds: number,
  digest?: string
): Promise<{ frame: VideoFrame; reused: boolean }> {
  if (!Number.isFinite(atSeconds) || atSeconds < 0 || atSeconds > durationSeconds) {
    throw new ChatVideoError(
      "invalid_time",
      `atSeconds must be between 0 and ${durationSeconds.toFixed(1)} for this video.`
    );
  }
  const at = Math.min(atSeconds, Math.max(0, durationSeconds - 0.05));
  const atMs = Math.round(at * 1000) / 1000;
  // Without a digest the sandbox-relative path's own directory name (the att_
  // id) still keys the cache, so two different videos can never reuse each
  // other's frame at the same timestamp.
  const pathKey = digest ?? relativePath.split("/").slice(-2, -1)[0] ?? "video";
  const framesDir = digest === undefined
    ? `/tmp/puffle-video-frame-${pathKey}-${atMs}`
    : `${videoFrameCacheDir(digest)}/at-${atMs}`;
  const { frames, reused } = await extractFrames(computer, relativePath, [atMs], framesDir);
  const frame = frames[0];
  if (frame === undefined) {
    throw new ChatVideoError("video_unreadable", "No frame could be read near that timestamp.");
  }
  return { frame, reused };
}

export interface VideoAnalysis {
  readonly probe: VideoProbe;
  readonly frames: readonly VideoFrame[];
  /** True when the summary frames came from an earlier extraction of the same video. */
  readonly framesReused: boolean;
}

export interface AnalyzeVideoOptions {
  readonly atSeconds?: number;
  readonly digest?: string;
  /** A verified earlier probe for this digest+version, skipping ffprobe. */
  readonly probe?: VideoProbe;
  /** Stage timer, mirroring measureAttachmentStage's (stage, work) shape. */
  readonly measure?: <T>(stage: "ffprobe" | "frame_extract", work: () => Promise<T>) => Promise<T>;
}

/**
 * Where summary frames live between calls: `attachments/.video-frames/<key>`,
 * keyed by the upload digest and analysis version so a re-asked question reuses
 * the extraction and a changed pipeline never reads stale frames.
 */
export function videoFrameCacheDir(digest: string): string {
  return `attachments/.video-frames/${digest.slice(0, 16)}-${VIDEO_ANALYSIS_VERSION}`;
}

/**
 * Installs ffmpeg if needed, probes the video, and returns frames: one frame
 * near `atSeconds` when given, else the evenly spaced summary set (reused when
 * this computer already extracted the same digest at this version).
 */
export async function analyzeVideo(
  computer: VideoComputer,
  relativePath: string,
  options: AnalyzeVideoOptions = {}
): Promise<VideoAnalysis> {
  const measure = options.measure
    ?? (<T>(_: "ffprobe" | "frame_extract", work: () => Promise<T>): Promise<T> => work());
  await ensureFfmpeg(computer);
  const probe: VideoProbe = options.probe ?? await measure("ffprobe", () => probeVideo(computer, relativePath));
  if (options.atSeconds !== undefined) {
    const { frame, reused } = await measure("frame_extract", () =>
      extractFrameAt(computer, relativePath, options.atSeconds!, probe.durationSeconds, options.digest));
    return { probe, frames: [frame], framesReused: reused };
  }
  const summaryKey = options.digest ?? relativePath.split("/").slice(-2, -1)[0] ?? "video";
  const framesDir = options.digest === undefined
    ? `/tmp/puffle-video-frames-${summaryKey}-${VIDEO_ANALYSIS_VERSION}`
    : videoFrameCacheDir(options.digest);
  const { frames, reused } = await measure("frame_extract", () =>
    extractFrames(computer, relativePath, videoFrameTimes(probe.durationSeconds), framesDir));
  if (frames.length === 0) {
    throw new ChatVideoError("video_unreadable", "No frames could be read from this video.");
  }
  return { probe, frames, framesReused: reused };
}
