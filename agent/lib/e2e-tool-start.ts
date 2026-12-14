import { access, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TOOL_START_ROOT = path.join(os.tmpdir(), "puffle-e2e-tool-started");

/** The per-run temporary directory that carries mock-tool execution markers. */
export function e2eToolStartDirectory(): string | undefined {
  const configured = process.env.PUFFLE_E2E_TOOL_START_DIR;
  if (configured === undefined || configured.trim().length === 0) return undefined;

  const directory = path.resolve(configured);
  const relative = path.relative(TOOL_START_ROOT, directory);
  if (relative.length === 0 || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("PUFFLE_E2E_TOOL_START_DIR must be a run directory below the E2E temporary root");
  }
  return directory;
}

/** The marker an E2E test waits for after its mock-only tool has entered execute(). */
export function e2eToolStartMarker(nonce: string): string | undefined {
  const directory = e2eToolStartDirectory();
  if (directory === undefined) return undefined;
  return path.join(directory, `${encodeURIComponent(nonce)}.started`);
}

/** Records the exact point at which the mock-only sleep tool begins execution. */
export async function markE2EToolStarted(nonce: string): Promise<void> {
  const marker = e2eToolStartMarker(nonce);
  if (marker === undefined) return;
  await mkdir(path.dirname(marker), { recursive: true });
  await writeFile(marker, "");
}

/** The file an E2E test writes to end a mock-only sleep before its limit. */
export function e2eToolReleaseMarker(nonce: string): string | undefined {
  const directory = e2eToolStartDirectory();
  if (directory === undefined) return undefined;
  return path.join(directory, `${encodeURIComponent(nonce)}.release`);
}

/** Marks the sleep started, then waits `ms` or until the test releases it. */
export async function sleepUntilE2EReleased(nonce: string, ms: number): Promise<void> {
  await markE2EToolStarted(nonce);
  const release = e2eToolReleaseMarker(nonce);
  const deadline = Date.now() + ms;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    if (release !== undefined) {
      try {
        await access(release);
        return;
      } catch {
        // Not released yet.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 100)));
  }
}

/** Removes all markers for this E2E run. */
export async function clearE2EToolStartMarkers(): Promise<void> {
  const directory = e2eToolStartDirectory();
  if (directory === undefined) return;
  await rm(directory, { force: true, recursive: true });
}
