import { NextResponse } from "next/server";
import { withConsoleOrg } from "@/lib/server/console";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Below Vercel's 4.5 MB request body limit; five minutes of 32 kbps audio is about 1.2 MB. */
export const DICTATION_MAX_BYTES = 4_000_000;
const TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
/** Used once when the first model gets stuck repeating itself. */
const RETRY_MODEL = "gpt-4o-transcribe";
/** The recorder's bitrate, for estimating length when the browser does not send it. */
const RECORDING_BITS_PER_SECOND = 32_000;

/**
 * Transcription models sometimes loop on one sentence until they run out of
 * tokens. Faster than anyone can talk means that happened.
 */
export function runawayTranscript(text: string, seconds: number): boolean {
  return text.length > 200 + 40 * seconds;
}

/** The deployment's own OpenAI key, the same one managed chat models use. */
function openAIEnv(env: NodeJS.ProcessEnv = process.env) {
  if (env.PUFFLE_MOCK_MODEL === "1") return undefined;
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  return { apiKey, baseUrl: (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com/v1").replace(/\/+$/, "") };
}

/**
 * Turns a dictation recording into text for browsers that have no working
 * speech service of their own. The audio goes straight to OpenAI and back;
 * nothing is stored.
 */
export async function POST(request: Request) {
  return withConsoleOrg(async () => {
    const openai = openAIEnv();
    if (openai === undefined) return NextResponse.json({ ok: false, error: "dictation_unavailable" }, { status: 503 });
    if (Number(request.headers.get("content-length") ?? 0) > DICTATION_MAX_BYTES) {
      return NextResponse.json({ ok: false, error: "audio_too_large" }, { status: 413 });
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return NextResponse.json({ ok: false, error: "invalid_audio" }, { status: 400 });
    }
    const audio = form.get("audio");
    if (!(audio instanceof Blob) || audio.size === 0) {
      return NextResponse.json({ ok: false, error: "invalid_audio" }, { status: 400 });
    }
    if (audio.size > DICTATION_MAX_BYTES) return NextResponse.json({ ok: false, error: "audio_too_large" }, { status: 413 });
    const lang = form.get("lang");
    const language = typeof lang === "string" ? /^([a-z]{2,3})(?:[-_]|$)/i.exec(lang)?.[1]?.toLowerCase() : undefined;

    // The longer of what the browser reports and what the audio size implies, so neither can force a retry.
    const reported = Number(form.get("durationMs"));
    const seconds = Math.max(Number.isFinite(reported) ? reported / 1000 : 0, (audio.size * 8) / RECORDING_BITS_PER_SECOND);
    const deadline = AbortSignal.timeout(55_000);

    let text = await transcribe(openai, audio, TRANSCRIPTION_MODEL, language, deadline);
    if (typeof text === "string" && runawayTranscript(text, seconds)) {
      console.warn("[dictation] runaway transcript, retrying", { chars: text.length, seconds: Math.round(seconds) });
      text = await transcribe(openai, audio, RETRY_MODEL, language, deadline);
      if (typeof text === "string" && runawayTranscript(text, seconds)) text = undefined;
    }
    if (typeof text !== "string") return NextResponse.json({ ok: false, error: "transcription_failed" }, { status: 502 });
    return NextResponse.json({ ok: true, text });
  }, "/api/dictation");
}

async function transcribe(
  openai: { apiKey: string; baseUrl: string },
  audio: Blob,
  model: string,
  language: string | undefined,
  signal: AbortSignal
): Promise<string | undefined> {
  const upload = new FormData();
  upload.append("file", audio, audio instanceof File && audio.name ? audio.name : "dictation.webm");
  upload.append("model", model);
  if (language !== undefined) upload.append("language", language);
  let response: Response;
  try {
    response = await fetch(`${openai.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${openai.apiKey}` },
      body: upload,
      signal
    });
  } catch {
    return undefined;
  }
  const reply = (await response.json().catch(() => null)) as { text?: unknown } | null;
  if (!response.ok || typeof reply?.text !== "string") {
    console.warn("[dictation] transcription failed", { status: response.status });
    return undefined;
  }
  return reply.text.trim();
}
