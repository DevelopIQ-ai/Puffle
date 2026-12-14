"use client";

import { voiceLevel } from "@/lib/voice-level";

/** The longest recording sent for transcription, which keeps uploads under the request size limit. */
export const RECORDED_DICTATION_MAX_MS = 5 * 60_000;
/** How long transcribing a finished recording may take before dictation gives up. */
export const RECORDED_DICTATION_TRANSCRIBE_MS = 60_000;

const SPEECH_LEVEL = 0.2;
const SAMPLE_MS = 100;
const AUDIO_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

/** Whether this browser can record the microphone for transcription by Puffle. */
export function recordedDictationAvailable(): boolean {
  return typeof window.MediaRecorder === "function" && typeof navigator.mediaDevices?.getUserMedia === "function";
}

function microphoneError(cause: unknown): string {
  const name = cause instanceof Error || (typeof cause === "object" && cause !== null) ? (cause as { name?: unknown }).name : undefined;
  if (name === "NotAllowedError" || name === "SecurityError") return "not-allowed";
  return "audio-capture";
}

/**
 * Dictation for browsers whose own speech service is missing or unreachable:
 * records the microphone, then Puffle transcribes the recording when the
 * person finishes. The words arrive once, at the end, instead of live.
 */
export class RecordedSpeechRecognition {
  continuous = true;
  interimResults = false;
  lang = "";
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null = null;
  /** Called while the microphone hears someone talking, so silence can close it. */
  onspeech: (() => void) | null = null;
  /** Called when the recording reaches its length limit, so the caller can stop it like a manual stop. */
  onlimit: (() => void) | null = null;
  private stream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private context: AudioContext | null = null;
  private meter: ReturnType<typeof setInterval> | null = null;
  private limit: ReturnType<typeof setTimeout> | null = null;
  private upload: AbortController | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private finished = false;

  start() {
    void navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }).then(
      (stream) => this.record(stream),
      (cause) => this.fail(microphoneError(cause))
    );
  }

  stop() {
    if (this.recorder === null) {
      // Still waiting on microphone permission, so there is nothing to transcribe.
      this.abort();
      this.onend?.();
      return;
    }
    if (this.recorder.state !== "inactive") this.recorder.stop();
  }

  abort() {
    this.finished = true;
    this.upload?.abort();
    if (this.recorder !== null) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      if (this.recorder.state !== "inactive") {
        try { this.recorder.stop(); } catch { /* Already stopped. */ }
      }
    }
    this.release();
  }

  private record(stream: MediaStream) {
    if (this.finished) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    this.stream = stream;
    try {
      const Recorder = window.MediaRecorder;
      const mimeType = AUDIO_TYPES.find((type) => Recorder.isTypeSupported?.(type));
      const recorder = new Recorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32_000 });
      this.recorder = recorder;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) this.chunks.push(event.data);
      };
      recorder.onstop = () => void this.transcribe(recorder.mimeType || mimeType || "audio/webm");
      recorder.start(1000);
      this.startedAt = Date.now();
    } catch {
      this.fail("audio-capture");
      return;
    }
    this.listen(stream);
    this.limit = setTimeout(() => (this.onlimit ? this.onlimit() : this.stop()), RECORDED_DICTATION_MAX_MS);
    this.onstart?.();
  }

  private listen(stream: MediaStream) {
    const Context = window.AudioContext ?? (window as AudioWindow).webkitAudioContext;
    try {
      if (Context === undefined) throw new Error("No AudioContext");
      const context = new Context();
      this.context = context;
      // Created after the permission prompt, so some browsers start it suspended.
      void context.resume().catch(() => undefined);
      const analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      context.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      this.meter = setInterval(() => {
        // A detector that is not running cannot prove silence, so keep the mic open.
        if (context.state !== "running") {
          if (context.state === "suspended") void context.resume().catch(() => undefined);
          this.onspeech?.();
          return;
        }
        analyser.getFloatTimeDomainData(samples);
        if (voiceLevel(samples) >= SPEECH_LEVEL) this.onspeech?.();
      }, SAMPLE_MS);
    } catch {
      // No way to hear silence: keep the mic open until Stop or the length limit.
      this.meter = setInterval(() => this.onspeech?.(), SAMPLE_MS);
    }
  }

  private async transcribe(type: string) {
    const audio = new Blob(this.chunks, { type });
    this.release();
    if (this.finished) return;
    if (audio.size === 0) {
      this.fail("no-speech");
      return;
    }
    const body = new FormData();
    body.append("audio", audio, `dictation.${type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm"}`);
    if (this.lang) body.append("lang", this.lang);
    body.append("durationMs", String(Date.now() - this.startedAt));
    const upload = new AbortController();
    this.upload = upload;
    const timer = setTimeout(() => upload.abort(), RECORDED_DICTATION_TRANSCRIBE_MS);
    let transcript: string;
    try {
      const response = await fetch("/api/dictation", { method: "POST", body, signal: upload.signal });
      const reply = (await response.json().catch(() => ({}))) as { ok?: boolean; text?: unknown; error?: unknown };
      if (!response.ok || reply.ok !== true || typeof reply.text !== "string") {
        this.fail(reply.error === "dictation_unavailable" ? "transcription-unavailable" : "transcription-failed");
        return;
      }
      transcript = reply.text.trim();
    } catch {
      this.fail("transcription-failed");
      return;
    } finally {
      clearTimeout(timer);
      this.upload = null;
    }
    if (this.finished) return;
    if (transcript.length === 0) {
      this.fail("no-speech");
      return;
    }
    this.onresult?.({ results: [[{ transcript }]] });
    this.finish();
  }

  private fail(error: string) {
    if (this.finished) return;
    this.onerror?.({ error });
    this.abort();
  }

  private finish() {
    if (this.finished) return;
    this.finished = true;
    this.release();
    this.onend?.();
  }

  private release() {
    if (this.meter !== null) clearInterval(this.meter);
    this.meter = null;
    if (this.limit !== null) clearTimeout(this.limit);
    this.limit = null;
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    void this.context?.close().catch(() => undefined);
    this.context = null;
  }
}
