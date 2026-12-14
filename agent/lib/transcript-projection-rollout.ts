type Environment = Readonly<Record<string, string | undefined>>;

/** Canonical backfill apply is independently gated from reads and live writes. */
export function transcriptProjectionBackfillEnabled(env: Environment = process.env): boolean {
  return env.PUFFLE_TRANSCRIPT_PROJECTION_BACKFILL === "1";
}
