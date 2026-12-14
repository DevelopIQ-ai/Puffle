// Self-host has no billing, but still shares computer activity. Replaces edition.ts in the self-host copy.
import { recordedComputeActivity } from "./compute-meter.ts";

export const computeMeter = recordedComputeActivity();
