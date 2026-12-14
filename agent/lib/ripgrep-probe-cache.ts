import type { SandboxSession } from "eve/sandbox";

/**
 * The exact command eve's `glob` and `grep` tools run before every search to
 * learn whether ripgrep works in the sandbox. If eve changes it, nothing here
 * matches and every search simply probes again, as it did before.
 */
export const EVE_RIPGREP_PROBE =
  "command -v rg >/dev/null 2>&1 || exit 127; rg --line-number --color=never --hidden --glob '!.git/*' --max-count 1 -- '__eve_ripgrep_probe_never_matches__' /dev/null";

type RunResult = Awaited<ReturnType<SandboxSession["run"]>>;

const MACHINE_LIMIT = 1_000;
const available = new Map<string, RunResult>();

function workingProbe(result: RunResult): boolean {
  return (result.exitCode === 0 || result.exitCode === 1) && result.stderr.trim().length === 0;
}

/**
 * Answers eve's ripgrep probe from memory once a machine has said ripgrep
 * works, so a search runs one command instead of two.
 *
 * Eve hands a tool a new sandbox object on every attach, so its own caches do
 * not outlive one tool call; this one is keyed by the machine id, which a
 * session computer keeps across attaches. A sandbox without an id, a failed
 * probe, and every other command go to the sandbox unchanged.
 */
export function withCachedRipgrepProbe<T extends SandboxSession>(sandbox: T): T {
  const id = (sandbox as { readonly id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0) return sandbox;
  return new Proxy(sandbox, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== "run" || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      const run = value as SandboxSession["run"];
      return async (options: Parameters<SandboxSession["run"]>[0]) => {
        if (options.command !== EVE_RIPGREP_PROBE) return await run.call(target, options);
        const known = available.get(id);
        if (known !== undefined) return known;
        const result = await run.call(target, options);
        if (workingProbe(result)) {
          if (available.size >= MACHINE_LIMIT) {
            const oldest = available.keys().next().value;
            if (oldest !== undefined) available.delete(oldest);
          }
          available.set(id, result);
        }
        return result;
      };
    }
  });
}

/** Test seam: forget every cached probe. */
export function clearRipgrepProbeCache(): void {
  available.clear();
}
