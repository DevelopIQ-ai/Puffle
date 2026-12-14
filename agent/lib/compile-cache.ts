import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { constants, enableCompileCache } from "node:module";
import { dirname, join } from "node:path";
import { performance as nodePerformance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { cachedDataVersionTag } from "node:v8";

declare global {
  var __nitro_main__: string | undefined;
  var __puffle_runtime_boot_ms__: number | undefined;
}

/** Written beside the server entry by scripts/build-compile-cache.mjs. */
export const COMPILE_CACHE_DIRECTORY = "compile-cache";

export type BundledCompileCacheStatus = "enabled" | "absent" | "mismatch" | "failed";

/**
 * The directory name Node files this process's cache under: its version,
 * architecture, V8 version and flags, and user id. A cache built under any
 * other name would only make Node try to write a new one to a read-only bundle.
 */
export function compileCacheTag(version: string, arch: string, v8Tag: number, uid: number | undefined): string {
  const tag = `${version}-${arch}-${(v8Tag >>> 0).toString(16).padStart(8, "0")}`;
  return uid === undefined ? tag : `${tag}-${uid}`;
}

export function compatibleCompileCache(entries: readonly string[], tag: string): boolean {
  return entries.includes(tag);
}

/** Lets the bundle's remaining modules load from the build's compiled code instead of compiling at cold start. */
export function enableBundledCompileCache(main: string | undefined = globalThis.__nitro_main__): BundledCompileCacheStatus {
  if (typeof main !== "string" || !main.startsWith("file:")) return "absent";
  const directory = join(dirname(fileURLToPath(main)), COMPILE_CACHE_DIRECTORY);
  if (!existsSync(directory)) return "absent";
  const entries = readdirSync(directory);
  const runtime = compileCacheTag(process.version, process.arch, cachedDataVersionTag(), process.getuid?.());
  if (!compatibleCompileCache(entries, runtime)) {
    console.info(JSON.stringify({ event: "compile_cache", status: "mismatch", runtime, built: entries, execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null }));
    return "mismatch";
  }
  const startedMs = performance.now();
  const result = enableCompileCache({ directory, portable: true });
  const early = result.status === constants.compileCacheStatus.ALREADY_ENABLED;
  const status = result.status === constants.compileCacheStatus.ENABLED || early ? "enabled" : "failed";
  if (status === "enabled") console.info(JSON.stringify({ event: "compile_cache", status, early, runtime, bootMs: Math.round(globalThis.__puffle_runtime_boot_ms__ ?? startedMs), instrumentationMs: Math.round(startedMs), nodeBootstrapMs: Math.round(nodePerformance.nodeTiming.bootstrapComplete), ms: Math.round(performance.now() - startedMs) }));
  if (status === "failed") console.info(JSON.stringify({ event: "compile_cache", status, message: result.message ?? null, directory, entries: entries.map((name) => probeEntry(join(directory, name), name)) }));
  return status;
}

/** What the runtime file system answers for a cache entry, to explain a cache Node could not open. */
function probeEntry(path: string, name: string): { name: string; directory: boolean | string; mkdir: string } {
  let directory: boolean | string;
  try {
    directory = statSync(path).isDirectory();
  } catch (error) {
    directory = (error as NodeJS.ErrnoException).code ?? "error";
  }
  let mkdir = "ok";
  try {
    mkdirSync(path);
  } catch (error) {
    mkdir = (error as NodeJS.ErrnoException).code ?? "error";
  }
  return { name, directory, mkdir };
}
