import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eveServerFunctions } from "./eve-server-functions.mjs";
import { compileCacheExecutables } from "./compile-cache-runtimes.mjs";

// A cold server process spends most of its startup compiling the server
// bundle. This writes V8's compiled code beside each server entry, where
// agent/lib/compile-cache.ts enables it at startup. Only compilation runs here:
// the warm-up module's first import throws before any bundle code evaluates.
// A failure skips the cache and never fails the build, since the runtime
// simply compiles as before without it.
const CACHE_DIRECTORY = "compile-cache";
const STOP = "__puffle_compile_cache_stop.mjs";
const WARM = "__puffle_compile_cache_warm.mjs";
const MARKER = "puffle compile cache warm-up stops before evaluation";
const ENABLER = "__puffle_compile_cache.mjs";
const ENABLER_IMPORT = `import "./${ENABLER}";\n`;

// Imported first by the server entry, so the cache is on before any bundle
// module loads, Eve's own libraries included. Node names the cache it looks
// for exactly as compileCacheTag in agent/lib/compile-cache.ts does.
const ENABLER_SOURCE = `import { existsSync, readdirSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cachedDataVersionTag } from "node:v8";

globalThis.__puffle_runtime_boot_ms__ ??= performance.now();
try {
  const directory = join(dirname(fileURLToPath(import.meta.url)), ${JSON.stringify(CACHE_DIRECTORY)});
  const uid = process.getuid?.();
  const tag = \`\${process.version}-\${process.arch}-\${(cachedDataVersionTag() >>> 0).toString(16).padStart(8, "0")}\${uid === undefined ? "" : \`-\${uid}\`}\`;
  if (existsSync(directory) && readdirSync(directory).includes(tag)) enableCompileCache({ directory, portable: true });
} catch {}
`;

/** Makes the server entry turn the cache on before anything else loads, or stop doing so. */
export async function placeEnabler(directory, enabled) {
  const entry = new URL("index.mjs", directory);
  const source = await readFile(entry, "utf8");
  const rest = source.startsWith(ENABLER_IMPORT) ? source.slice(ENABLER_IMPORT.length) : source;
  if (enabled) {
    await writeFile(new URL(ENABLER, directory), ENABLER_SOURCE);
    await writeFile(entry, ENABLER_IMPORT + rest);
  } else {
    await rm(new URL(ENABLER, directory), { force: true });
    if (rest !== source) await writeFile(entry, rest);
  }
}
// Node files each cache under its process's user id, but a Vercel build runs as
// root and its functions run as user 1001 (seen in the runtime's compile_cache
// mismatch log). The cached code itself does not depend on the user.
const VERCEL_FUNCTION_UID = 1001;

// V8 names a cache by its flags too, and a Vercel function starts Node with
// --expose-gc (the only V8 flag in its execArgv that changes the name, seen in
// the runtime's compile_cache mismatch log), so the build compiles with it.
const VERCEL_FUNCTION_V8_FLAGS = ["--expose-gc"];

/** The V8 flags the deployed server starts Node with, so the build's cache carries the same name. */
export function runtimeV8Flags(env = process.env) {
  const listed = env.PUFFLE_COMPILE_CACHE_V8_FLAGS?.split(/\s+/u).filter((flag) => flag.startsWith("--"));
  if (listed !== undefined && listed.length > 0) return listed;
  return env.VERCEL ? VERCEL_FUNCTION_V8_FLAGS : [];
}

/** The user ids the deployed server runs as, when they differ from the build's. */
export function runtimeUids(env = process.env) {
  const listed = env.PUFFLE_COMPILE_CACHE_UIDS?.split(",").map((uid) => uid.trim()).filter((uid) => /^\d+$/u.test(uid)).map(Number);
  if (listed !== undefined && listed.length > 0) return listed;
  return env.VERCEL ? [VERCEL_FUNCTION_UID] : [];
}

/**
 * Files the build's cache under each runtime user id, so Node finds it under its
 * own name. Each extra id gets a real copy rather than a link, and a build user
 * that never runs the server gives its copy to the last id.
 */
export async function aliasForUids(cache, buildUid, uids) {
  const targets = [...new Set(uids)].filter((uid) => uid !== buildUid);
  if (targets.length === 0) return;
  const keep = uids.includes(buildUid);
  for (const entry of await readdir(cache)) {
    if (!entry.endsWith(`-${buildUid}`)) continue;
    const base = entry.slice(0, -String(buildUid).length);
    const source = new URL(entry, cache);
    for (const [index, uid] of targets.entries()) {
      const destination = new URL(`${base}${uid}`, cache);
      if (!keep && index === targets.length - 1) await rename(source, destination);
      else await cp(source, destination, { recursive: true });
    }
  }
}

/** The relative modules an entry loads with `import()`, which is how nitro loads its bundle. */
export function entryImports(source) {
  return [...new Set([...source.matchAll(/\bimport\(\s*["'](\.\/[^"']+)["']\s*\)/gu)].map((match) => match[1]))];
}

export async function warm(directory, executables = [process.execPath]) {
  const targets = entryImports(await readFile(new URL("index.mjs", directory), "utf8"));
  if (targets.length === 0) {
    await placeEnabler(directory, false);
    return "the server entry imports no bundle";
  }
  const cache = new URL(`${CACHE_DIRECTORY}/`, directory);
  await rm(cache, { recursive: true, force: true });
  await writeFile(new URL(STOP, directory), `throw new Error(${JSON.stringify(MARKER)});\n`);
  await writeFile(new URL(WARM, directory), [`./${STOP}`, ...targets].map((path) => `import ${JSON.stringify(path)};\n`).join(""));
  try {
    const program = `
      import { constants, enableCompileCache, flushCompileCache, getCompileCacheDir } from "node:module";
      import { readdirSync } from "node:fs";
      import { basename } from "node:path";
      const enabled = enableCompileCache({ directory: ${JSON.stringify(fileURLToPath(cache))}, portable: true });
      if (enabled.status !== constants.compileCacheStatus.ENABLED) throw new Error(enabled.message ?? "compile cache unavailable");
      try {
        await import(${JSON.stringify(new URL(WARM, directory).href)});
      } catch (error) {
        if (error?.message !== ${JSON.stringify(MARKER)}) throw error;
      }
      flushCompileCache();
      const directory = getCompileCacheDir();
      if (!directory || readdirSync(directory).length === 0) throw new Error("No compiled modules were cached");
      console.log(JSON.stringify({ node: process.version, tag: basename(directory) }));
    `;
    const variants = [];
    for (const executable of executables) {
      const result = spawnSync(executable, [...runtimeV8Flags(), "--input-type=module", "--eval", program], {
        cwd: fileURLToPath(directory), encoding: "utf8", timeout: 120_000
      });
      if (result.status !== 0) {
        await rm(cache, { recursive: true, force: true });
        await placeEnabler(directory, false);
        return (result.stderr || result.error?.message || `exit ${result.status}`).trim().split("\n")[0];
      }
      variants.push(JSON.parse(result.stdout.trim()));
    }
    const buildUid = process.getuid?.();
    try {
      if (buildUid !== undefined) await aliasForUids(cache, buildUid, runtimeUids());
      const uids = runtimeUids();
      for (const variant of variants) {
        const tags = uids.length === 0 ? [variant.tag] : uids.map(uid => variant.tag.replace(/-\d+$/u, `-${uid}`));
        for (const tag of tags) {
          if ((await readdir(new URL(`${tag}/`, cache))).length === 0) throw new Error(`empty cache variant: ${tag}`);
        }
      }
    } catch (error) {
      await rm(cache, { recursive: true, force: true });
      await placeEnabler(directory, false);
      return `runtime cache copy failed: ${error?.message ?? error}`;
    }
    await placeEnabler(directory, true);
    console.info(JSON.stringify({ event: "compile_cache_build", status: "ready", directory: fileURLToPath(directory), nodes: variants.map(variant => variant.node), tags: await readdir(cache) }));
    return undefined;
  } finally {
    await rm(new URL(STOP, directory), { force: true });
    await rm(new URL(WARM, directory), { force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const compilers = await mkdtemp(join(tmpdir(), "puffle-cache-node-"));
  try {
    let executables = [process.execPath];
    try {
      executables = await compileCacheExecutables(compilers);
    } catch (error) {
      console.warn(JSON.stringify({ event: "compile_cache_build", status: "partial", reason: error.message }));
    }
    for (const directory of await eveServerFunctions(new URL("../", import.meta.url))) {
      const skipped = await warm(directory, executables);
      if (skipped !== undefined) console.warn(`compile cache skipped for ${fileURLToPath(directory)}: ${skipped}`);
    }
  } finally {
    await rm(compilers, { recursive: true, force: true });
  }
}
