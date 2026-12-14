import { query } from "./db";

/**
 * Durable metadata for a video the agent already inspected, keyed by the
 * upload's sha256 so an identical re-upload is recognized and a changed
 * processing pipeline (version bump) never reads a stale answer. The row holds
 * only metadata: probe results, which timestamps were sampled and transcript
 * state. Frames are regenerable from the upload and are never stored here.
 */
export interface ChatVideoAnalysisKey {
  readonly orgId: string;
  readonly environment: string;
  readonly digest: string;
  readonly version: string;
}

export type ChatVideoTranscriptStatus = "none" | "unavailable" | "ready" | "failed";

export interface ChatVideoAnalysis extends ChatVideoAnalysisKey {
  readonly mediaType: "video/mp4" | "video/webm";
  readonly durationMs: number;
  readonly hasAudio: boolean;
  readonly frameTimes: readonly number[];
  readonly transcriptStatus: ChatVideoTranscriptStatus;
  readonly transcript: string | null;
}

const TRANSCRIPT_STATUSES = new Set<ChatVideoTranscriptStatus>(["none", "unavailable", "ready", "failed"]);

function keyValues(input: ChatVideoAnalysisKey): string[] {
  if (input.orgId.length === 0 || input.orgId.length > 256 || input.environment.length === 0
    || input.environment.length > 256 || !/^[a-f0-9]{64}$/.test(input.digest)
    || !/^[a-zA-Z0-9_.-]{1,64}$/.test(input.version)) {
    throw new Error("invalid chat video analysis key");
  }
  return [input.orgId, input.environment, input.digest, input.version];
}

export async function getChatVideoAnalysis(input: ChatVideoAnalysisKey): Promise<ChatVideoAnalysis | null> {
  const rows = await query<Record<string, unknown> & {
    media_type: string; duration_ms: number | string; has_audio: boolean;
    frame_times: unknown; transcript_status: string; transcript: string | null;
  }>(
    `SELECT media_type, duration_ms, has_audio, frame_times, transcript_status, transcript
       FROM chat_video_analysis
      WHERE org_id = $1 AND environment = $2 AND digest = $3 AND version = $4 LIMIT 1`,
    keyValues(input)
  );
  const row = rows[0];
  if (row === undefined) return null;
  const mediaType = row.media_type === "video/mp4" || row.media_type === "video/webm" ? row.media_type : null;
  const durationMs = Number(row.duration_ms);
  const transcriptStatus = TRANSCRIPT_STATUSES.has(row.transcript_status as ChatVideoTranscriptStatus)
    ? row.transcript_status as ChatVideoTranscriptStatus : null;
  if (mediaType === null || !Number.isSafeInteger(durationMs) || durationMs < 0 || transcriptStatus === null) return null;
  const frameTimes = Array.isArray(row.frame_times)
    ? row.frame_times.filter((value): value is number => typeof value === "number" && Number.isFinite(value))
    : [];
  return {
    ...input,
    mediaType,
    durationMs,
    hasAudio: row.has_audio === true,
    frameTimes,
    transcriptStatus,
    transcript: typeof row.transcript === "string" ? row.transcript : null
  };
}

/**
 * First writer wins: the probe for one digest and version is deterministic, so
 * a concurrent or repeated analysis keeps the row it found. Transcript fields
 * move through updateChatVideoTranscript once transcription ships.
 */
export async function writeChatVideoAnalysis(
  input: Omit<ChatVideoAnalysis, "transcriptStatus" | "transcript">
    & { readonly transcriptStatus?: ChatVideoTranscriptStatus }
): Promise<boolean> {
  if (input.mediaType !== "video/mp4" && input.mediaType !== "video/webm") throw new Error("invalid video media type");
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0) throw new Error("invalid video duration");
  if (!Array.isArray(input.frameTimes)
    || input.frameTimes.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0)) {
    throw new Error("invalid video frame times");
  }
  const transcriptStatus = input.transcriptStatus ?? (input.hasAudio ? "unavailable" : "none");
  if (!TRANSCRIPT_STATUSES.has(transcriptStatus)) throw new Error("invalid video transcript status");
  const rows = await query<Record<string, unknown>>(
    `INSERT INTO chat_video_analysis
       (org_id, environment, digest, version, media_type, duration_ms, has_audio, frame_times, transcript_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     ON CONFLICT (org_id, environment, digest, version) DO NOTHING RETURNING digest`,
    [...keyValues(input), input.mediaType, input.durationMs, input.hasAudio,
      JSON.stringify(input.frameTimes), transcriptStatus]
  );
  return rows.length > 0;
}
