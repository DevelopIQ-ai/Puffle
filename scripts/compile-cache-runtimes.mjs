import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const NODE_DISTRIBUTION = "https://nodejs.org/dist/";
const versionParts = version => typeof version === "string" && /^v\d+\.\d+\.\d+$/.test(version) ? version.slice(1).split(".").map(Number) : undefined;
const compareVersions = (a, b) => {
  const left = versionParts(a);
  const right = versionParts(b);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
};

/** Vercel rolls build and function Node versions independently. Cache both genuine releases. */
export function runtimeNodeVersions(releases, current) {
  const parts = versionParts(current);
  if (parts === undefined) throw new Error("Invalid build Node version");
  if (!Array.isArray(releases)) throw new Error("Invalid Node release index");
  const previous = [...new Set(releases.map(release => release?.version))]
    .filter(version => typeof version === "string" && versionParts(version)?.[0] === parts[0] && compareVersions(version, current) < 0)
    .sort((a, b) => compareVersions(b, a))[0];
  return previous === undefined ? [current] : [current, previous];
}

export function verifyNodeArchive(archive, checksums, name) {
  const expected = checksums.split(/\r?\n/u).map(line => line.trim().split(/\s+/u))
    .find(([, filename]) => filename === name)?.[0];
  if (!/^[a-f0-9]{64}$/u.test(expected ?? "") || createHash("sha256").update(archive).digest("hex") !== expected) {
    throw new Error(`Node archive checksum mismatch: ${name}`);
  }
}

async function download(path, maximumBytes) {
  const response = await fetch(new URL(path, NODE_DISTRIBUTION), { signal: AbortSignal.timeout(60_000), redirect: "error" });
  if (!response.ok) throw new Error(`Node distribution request failed: ${response.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maximumBytes) throw new Error("Node distribution response is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Installs a checksum-verified build-only compiler. It is never copied into a function. */
export async function installCompileCacheNode(version, directory) {
  if (versionParts(version) === undefined) throw new Error("Invalid runtime Node version");
  if (process.platform !== "linux" || !["x64", "arm64"].includes(process.arch)) throw new Error("Additional Node cache compilers require Linux x64 or arm64");
  const name = `node-${version}-linux-${process.arch}.tar.xz`;
  const [archive, checksums] = await Promise.all([
    download(`${version}/${name}`, 100 * 1024 * 1024), download(`${version}/SHASUMS256.txt`, 1024 * 1024)
  ]);
  verifyNodeArchive(archive, checksums.toString("utf8"), name);
  const destination = join(directory, version);
  await mkdir(destination, { recursive: true });
  const tarball = join(destination, name);
  try {
    await writeFile(tarball, archive);
    const extracted = spawnSync("tar", ["-xJf", tarball, "--strip-components=1", "-C", destination], { encoding: "utf8", timeout: 60_000 });
    if (extracted.status !== 0) throw new Error("Could not extract the verified Node compiler");
    const executable = join(destination, "bin/node");
    const actual = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 10_000 });
    if (actual.status !== 0 || actual.stdout.trim() !== version) throw new Error("Downloaded Node compiler version mismatch");
    return executable;
  } finally {
    await rm(tarball, { force: true });
  }
}

export async function compileCacheExecutables(directory, env = process.env) {
  if (!env.VERCEL) return [process.execPath];
  const releases = JSON.parse((await download("index.json", 5 * 1024 * 1024)).toString("utf8"));
  const versions = runtimeNodeVersions(releases, process.version);
  const additional = await Promise.all(versions.slice(1).map(version => installCompileCacheNode(version, directory)));
  return [process.execPath, ...additional];
}
