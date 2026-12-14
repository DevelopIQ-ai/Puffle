const SILENCE_DB = -55;
const LOUD_DB = -12;

/**
 * Loudness of one block of microphone samples (-1 to 1) on a decibel scale:
 * 0 at or below room quiet, 1 for a loud voice close to the mic.
 */
export function voiceLevel(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples.length; index++) sum += samples[index] * samples[index];
  const rms = Math.sqrt(sum / samples.length);
  if (!(rms > 0)) return 0;
  const db = 20 * Math.log10(rms);
  return Math.min(1, Math.max(0, (db - SILENCE_DB) / (LOUD_DB - SILENCE_DB)));
}
