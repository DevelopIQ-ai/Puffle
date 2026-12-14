// Build packages/executor/node_modules from the vendored install, so src/ runs directly
// under Node against the same files the vendored tree uses. Each package is linked from
// the vendored workspace that depends on it, and every link must share one copy of Effect:
// two copies silently break redacted values and fiber semantics across the boundary.
//
// The module directory is staged beside the real one and swapped in by renaming a
// symlink, which is atomic: a concurrent typecheck or test never sees node_modules
// missing or half-built. node_modules itself stays a symlink to a per-run dir.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.resolve(here, "../../vendor/executor");
const modules = path.join(here, "node_modules");
// Everything this script creates lives under a path segment named exactly
// `node_modules`. eve's dev watcher ignores only that segment name, so a staging
// directory beside the real one made every `next dev` lane report a change and
// rebuild the agent, 22 to 45 seconds per lane. The vendored install is already
// a `node_modules` tree and is already ignored.
const linkRoot = path.join(vendor, "node_modules", ".puffle-link");
const staging = path.join(linkRoot, String(process.pid));

// package -> vendored workspace whose install provides it
const links = {
  "@alchemy.run/cloudflare-runtime": "packages/sdk",
  effect: "packages/sdk",
  "@effect/platform-node": "packages/sdk",
  "@effect/platform-browser": "packages/sdk",
  "@effect/sql-pg": "apps/hosted/cloud",
  "@executor-js/sdk": "apps/hosted/cloud",
  "@executor-js/app-source": "apps/hosted/cloud",
  "@executor-js/app-templates": "apps/hosted/cloud",
  "@executor-js/mcp": "apps/hosted/cloud",
  "@executor-js/utils": "apps/hosted/cloud",
  "@modelcontextprotocol/sdk": "packages/app-templates",
  apps: "apps/hosted/cloud",
  capnweb: "packages/sdk",
  ws: "packages/sdk",
  "@types/ws": "packages/sdk",
  "@types/node": ".",
};

if (!existsSync(path.join(vendor, "node_modules"))) {
  console.error("vendor/executor is not installed: run npm run vendor:install --prefix packages/executor");
  process.exit(1);
}

// Staging dirs are named after their builder's pid, so a dir left behind by a
// dead run is garbage and a live one is never touched. The former layout put
// them beside node_modules; those are swept too so a checkout upgrades cleanly.
const staleRoots = [linkRoot, here];
const moduleStat = lstatSync(modules, { throwIfNoEntry: false });
const linkedDirectory = moduleStat?.isSymbolicLink() ? path.resolve(here, readlinkSync(modules)) : undefined;
for (const root of staleRoots) {
  if (!existsSync(root)) continue;
  for (const entry of readdirSync(root)) {
    const match = root === linkRoot ? /^(\d+)$/.exec(entry) : /^node_modules\.build-(\d+)$/.exec(entry);
    if (match === null) continue;
    if (path.join(root, entry) === linkedDirectory) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch {
      rmSync(path.join(root, entry), { recursive: true, force: true });
    }
  }
}

const buildStaging = () => {
  mkdirSync(linkRoot, { recursive: true });
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging);
  for (const [name, workspace] of Object.entries(links)) {
    const source = path.join(vendor, workspace, "node_modules", name);
    if (!existsSync(source)) {
      // Type packages are optional; runtime packages are not.
      if (name.startsWith("@types/")) continue;
      console.error(`vendored install has no ${name} under ${workspace}`);
      process.exit(1);
    }
    const target = path.join(staging, name);
    mkdirSync(path.dirname(target), { recursive: true });
    symlinkSync(realpathSync(source), target, "dir");
  }
};

// Already pointing at a complete dir this script built: nothing to do. Any
// older layout (single symlink, real directory) rebuilds.
const upToDate = () => {
  const stat = lstatSync(modules, { throwIfNoEntry: false });
  if (!stat?.isSymbolicLink()) return false;
  const current = path.resolve(here, readlinkSync(modules));
  const insideLinkRoot = path.relative(linkRoot, current);
  if (!/^\d+$/.test(insideLinkRoot) || !existsSync(current)) return false;
  return Object.keys(links).every(
    (name) => name.startsWith("@types/") || existsSync(path.join(current, name)),
  );
};

const effects = new Set(
  Object.values(links).map((workspace) => path.join(vendor, workspace, "node_modules", "effect"))
    .filter((candidate) => existsSync(candidate))
    .map((candidate) => realpathSync(candidate)),
);
if (effects.size !== 1) {
  console.error(`vendored workspaces resolve ${effects.size} copies of effect:\n${[...effects].join("\n")}`);
  process.exit(1);
}

if (!upToDate()) {
  buildStaging();
  // The swap link is created under the ignored root too, and points at the
  // staging dir relative to `here` so it still resolves after the rename.
  const swap = path.join(linkRoot, `swap-${process.pid}`);
  try {
    rmSync(swap, { force: true });
    symlinkSync(path.relative(here, staging), swap, "dir");
    renameSync(swap, modules);
  } catch (error) {
    // rename refuses to replace a non-empty real directory: the old layout was a
    // directory of links, so removing it first is the only non-atomic step, once.
    rmSync(swap, { force: true });
    if (error?.code !== "EEXIST" && error?.code !== "ENOTEMPTY" && error?.code !== "EISDIR") throw error;
    rmSync(modules, { recursive: true, force: true });
    symlinkSync(path.relative(here, staging), swap, "dir");
    renameSync(swap, modules);
  }
  // The superseded build dir stays: a reader that resolved through it before the
  // swap keeps working, and the sweep at the top removes it on a later run once
  // its builder's pid is gone.
}
