// Bundle packages/executor with the vendored Executor SDK into one ESM file.
// The vendored tree is a Bun workspace, so bare imports resolve from its install;
// bundling keeps a single copy of Effect shared by Puffle's code and the SDK.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { fingerprintFile, sourceFingerprint } from "./source-fingerprint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const vendor = path.resolve(here, "../../vendor/executor");
const workspace = path.join(vendor, "apps/hosted/cloud");
const esbuild = createRequire(path.join(vendor, "package.json"))("esbuild");

// Native binaries and build tools find their own files at runtime, so they stay
// external, pinned by absolute path to the install of the vendored file that
// imports them. A throw inside onResolve stalls esbuild, so failures are returned.
const pinnedExternals = {
  name: "pinned-externals",
  setup(build) {
    build.onResolve({ filter: /^(workerd|esbuild|bun|miniflare)(\/.*)?$/ }, (args) => {
      try {
        return { path: createRequire(args.importer).resolve(args.path), external: true };
      } catch {
        return { errors: [{ text: `cannot resolve ${args.path} from ${args.importer}` }] };
      }
    });
  },
};

// codemode's Node build transpiles model programs with the whole TypeScript compiler
// (about 9 MB here). Its workerd build passes programs through untranspiled, and plain
// JavaScript, which is what puffle's model writes, parses the same either way; only
// TypeScript-only syntax becomes a parse error. Executor makes the same choice on Cloudflare.
const codemodeWithoutTypeScript = {
  name: "codemode-without-typescript",
  setup(build) {
    build.onResolve({ filter: /^#transpile$/ }, (args) =>
      args.importer.includes("@opencode-ai/codemode")
        ? { path: path.join(path.dirname(args.importer), "transpile.workerd.js") }
        : undefined,
    );
  },
};

await esbuild.build({
  // Production entry only. The local workerd runtime resolves framework source from
  // its own location at runtime, so it runs from src/ (see vendor-link.mjs), never bundled.
  entryPoints: { index: path.join(here, "src/index.ts") },
  outdir: path.join(here, "dist"),
  splitting: true,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  nodePaths: [path.join(workspace, "node_modules"), path.join(vendor, "node_modules")],
  plugins: [pinnedExternals, codemodeWithoutTypeScript],
  // Whitespace and syntax only: names are kept so production stack traces stay readable.
  minifyWhitespace: true,
  minifySyntax: true,
  banner: { js: "import { createRequire as __puffleRequire } from 'node:module'; const require = __puffleRequire(import.meta.url);" },
  logLevel: "warning",
  logOverride: { "duplicate-object-key": "silent", "ignored-bare-import": "silent" },
  metafile: true,
}).then(async (result) => {
  const bytes = Object.values(result.metafile.outputs).reduce((sum, output) => sum + output.bytes, 0);
  await esbuild.build({
    entryPoints: [path.join(here, "src/migration.ts")],
    outfile: path.join(here, "dist/migration.mjs"),
    bundle: true,
    platform: "node", format: "esm", target: "node24",
    nodePaths: [path.join(workspace, "node_modules"), path.join(vendor, "node_modules")],
    plugins: [pinnedExternals],
    minifyWhitespace: true, minifySyntax: true,
    banner: { js: "import { createRequire as __puffleRequire } from 'node:module'; const require = __puffleRequire(import.meta.url);" },
    logLevel: "warning",
  });
  writeFileSync(fingerprintFile, `${sourceFingerprint()}\n`);
  console.log(`dist ${(bytes / 1024 / 1024).toFixed(1)} MB`);
});
