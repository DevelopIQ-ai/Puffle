// dist/ is committed, so deployments need no Bun and no vendored install. This fingerprint
// ties it to its inputs: build.mjs records it beside the bundle, and --check (run by
// verify-source.sh) fails when an input changed without a rebuild. It hashes file content
// from git's view of the tree, so it needs only git and node.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
export const fingerprintFile = path.join(here, "dist", "SOURCE_FINGERPRINT");

const inputs = [
  "vendor/executor",
  "packages/executor/src",
  "packages/executor/build.mjs",
  "packages/executor/source-fingerprint.mjs",
];

export const sourceFingerprint = () => {
  const listed = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", "--", ...inputs], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = listed.toString("utf8").split("\0").filter(Boolean).sort();
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(file);
    digest.update("\0");
    digest.update(createHash("sha256").update(readFileSync(path.join(root, file))).digest());
  }
  return digest.digest("hex");
};

if (process.argv.includes("--check")) {
  let recorded = "";
  try {
    recorded = readFileSync(fingerprintFile, "utf8").trim();
  } catch {
    // Missing counts as stale.
  }
  if (recorded !== sourceFingerprint()) {
    console.error(
      "packages/executor/dist is stale: its sources changed. Run npm run vendor:install and npm run build in packages/executor, then commit dist/.",
    );
    process.exit(1);
  }
}
