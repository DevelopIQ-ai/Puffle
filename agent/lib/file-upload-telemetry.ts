import { errorAlertEnvironment } from "./error-alert-routing.ts";
import { type PostHogEventSink } from "./posthog-events.ts";
import { diagnosticPostHogEventSink } from "./posthog-diagnostic-routing.ts";

export type FileAttachmentTelemetryEvent =
  | "file_upload_completed"
  | "file_attachment_bound"
  | "file_copy_ready"
  | "file_copy_failed"
  | "attachment_stage_completed"
  | "attachment_stage_failed";

const stages = [
  "computer_open", "copy_presence", "original_read", "copy_write", "copy_verify", "upload_verify",
  "image_save", "image_load", "ocr", "ffprobe", "frame_extract", "audio_extract", "transcribe"
] as const;
export type AttachmentStage = typeof stages[number];

export interface FileAttachmentTelemetryInput {
  readonly event: FileAttachmentTelemetryEvent;
  readonly orgId: string;
  readonly memberId?: string;
  readonly attachmentId?: string;
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly bytes?: number;
  readonly durationMs?: number;
  readonly stage?: AttachmentStage;
  readonly cacheHit?: boolean;
  readonly attempt?: number;
  readonly providerCategory?: "private_blob" | "session_computer" | "tenant_database";
  readonly errorCode?: "integrity_mismatch" | "permission_denied" | "computer_unavailable" | "storage_unavailable" | "lease_lost";
}

const safeId = (value: string | undefined): string | undefined =>
  value !== undefined && value.length <= 256 && /^[A-Za-z0-9_.:@-]+$/u.test(value) ? value : undefined;
const boundedCount = (value: number | undefined, maximum: number): number | undefined =>
  value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= maximum ? value : undefined;

/** Emits lifecycle metadata only. File names, content and provider error prose are never accepted. */
export function captureFileAttachmentTelemetry(
  input: FileAttachmentTelemetryInput,
  sink: PostHogEventSink | undefined = diagnosticPostHogEventSink(input),
  env: NodeJS.ProcessEnv = process.env
): void {
  if (sink === undefined || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(input.orgId)) return;
  const attachmentId = safeId(input.attachmentId);
  const sessionId = safeId(input.sessionId);
  const turnId = safeId(input.turnId);
  const bytes = boundedCount(input.bytes, 100 * 1024 * 1024);
  const durationMs = boundedCount(input.durationMs, 60 * 60_000);
  const attempt = boundedCount(input.attempt, 3);
  const release = env.PUFFLE_RELEASE_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "unknown";
  try {
    sink.capture({
      distinctId: `org:${input.orgId}:file_attachments`,
      event: input.event,
      properties: {
        puffle_organization_id: input.orgId,
        environment: errorAlertEnvironment(env),
        release: /^[A-Za-z0-9_.:-]{1,160}$/u.test(release) ? release : "unknown",
        ...(attachmentId === undefined ? {} : { attachment_id: attachmentId }),
        ...(sessionId === undefined ? {} : { chat_id: sessionId, $ai_session_id: sessionId }),
        ...(turnId === undefined ? {} : { turn_id: turnId }),
        ...(bytes === undefined ? {} : { byte_count: bytes }),
        ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
        ...(input.stage === undefined || !stages.includes(input.stage) ? {} : { stage: input.stage }),
        ...(typeof input.cacheHit === "boolean" ? { cache_hit: input.cacheHit } : {}),
        ...(attempt === undefined ? {} : { attempt }),
        ...(input.providerCategory === undefined ? {} : { provider_category: input.providerCategory }),
        ...(input.errorCode === undefined ? {} : { error_code: input.errorCode }),
        $process_person_profile: false
      },
      groups: { organization: input.orgId },
      disableGeoip: true
    });
  } catch { return; }
}

/** Measures runtime stages without exporting their results or error prose. */
export async function measureAttachmentStage<T>(
  input: Omit<FileAttachmentTelemetryInput, "event" | "durationMs"> & { readonly stage: AttachmentStage },
  work: () => PromiseLike<T>, sink?: PostHogEventSink
): Promise<T> {
  const startedAt = performance.now();
  let event: FileAttachmentTelemetryEvent = "attachment_stage_completed";
  try { return await work(); }
  catch (cause) { event = "attachment_stage_failed"; throw cause; }
  finally {
    captureFileAttachmentTelemetry({ ...input, event, durationMs: Math.round(performance.now() - startedAt) }, sink);
  }
}
