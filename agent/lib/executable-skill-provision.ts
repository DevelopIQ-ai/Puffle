import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { executableSkill, type ExecutableSkill } from "./executable-skills.ts";

interface SkillComputer {
  shell: { executeCommand(command: string, cwd?: string, env?: Record<string, string>, timeout?: number): Promise<{ exitCode: number; result: string }> };
  files: { uploadFile(bytes: Buffer, path: string, timeout?: number): Promise<void> };
}

export class SkillPreparationError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

const UV_VERSION = "0.11.20";
const UV_INSTALLER_SHA256 = "c8677f5b3cca8a2a89eaf4f4450c25ccaaff9ba211d33d2c147eaddad1e18bda";
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

async function launcherBytes(skill: ExecutableSkill): Promise<Buffer> {
  const candidates = [new URL(`../skills/${skill.slug}/assets/launcher.py`, import.meta.url)];
  let directory = new URL("./", import.meta.url);
  for (let depth = 0; depth < 5; depth += 1) {
    candidates.push(new URL(`skill-runtime/${skill.slug}/launcher.py`, directory));
    directory = new URL("../", directory);
  }
  for (const candidate of candidates) {
    try { return await readFile(candidate); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
  }
  throw new SkillPreparationError("launcher_missing", "Skill launcher is missing from the runtime bundle.");
}

/** Fetch only runtime-pinned public code. There is no arbitrary repo or secret input. */
async function sourceArchive(repository: string, commit: string, archiveSha256: string, signal?: AbortSignal): Promise<Buffer> {
  const response = await fetch(`https://codeload.github.com/${repository}/tar.gz/${commit}`, {
    redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])])
  }).catch(() => { throw new SkillPreparationError("source_unavailable", "Pinned skill source could not be fetched. Check public source availability."); });
  if (!response.ok || !response.body) throw new SkillPreparationError("source_unavailable", "Pinned skill source could not be fetched. Check public source availability.");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ARCHIVE_BYTES) throw new SkillPreparationError("source_size_limit", "Pinned skill source exceeds its size limit.");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => undefined); }
  const archive = Buffer.concat(chunks);
  if (createHash("sha256").update(archive).digest("hex") !== archiveSha256) {
    throw new SkillPreparationError("source_integrity_failed", "Pinned skill source failed integrity verification.");
  }
  return archive;
}

export async function prepareExecutableSkill(
  computer: SkillComputer,
  input: { name: string; callId: string; abortSignal?: AbortSignal },
  dependencies: { archive?: typeof sourceArchive; launcher?: typeof launcherBytes } = {}
) {
  const skill = executableSkill(input.name);
  if (!skill) return { prepared: false as const, code: "unsupported_skill" as const };
  if (input.abortSignal?.aborted) return { prepared: false as const, code: "cancelled" as const };
  const key = createHash("sha256").update(input.callId).digest("hex");
  const root = `/tmp/puffle-skills/${skill.slug}/${skill.commit}/${key}`;
  const [archive, launcher] = await Promise.all([
    (dependencies.archive ?? sourceArchive)(skill.repository, skill.commit, skill.archiveSha256, input.abortSignal),
    (dependencies.launcher ?? launcherBytes)(skill)
  ]);
  if (input.abortSignal?.aborted) return { prepared: false as const, code: "cancelled" as const };
  const mkdir = await computer.shell.executeCommand(`umask 077; mkdir -p ${root}`, undefined, undefined, 10);
  if (mkdir.exitCode !== 0) throw new SkillPreparationError("computer_directory_unavailable", "Skill preparation directory is unavailable.");
  await computer.files.uploadFile(archive, `${root}/source.tar.gz`, 30);
  await computer.files.uploadFile(launcher, `${root}/launcher.py`, 10);
  const script = `set -eu
umask 077
cd ${root}
mkdir -p source tools
tar -xzf source.tar.gz --strip-components=1 -C source
test -f source/${skill.entrypoint}
if [ ! -x tools/uv ] || [ "$(tools/uv --version)" != "uv ${UV_VERSION}" ]; then
  curl -fsSL https://astral.sh/uv/${UV_VERSION}/install.sh -o uv-installer.sh
  printf '%s  %s\\n' '${UV_INSTALLER_SHA256}' uv-installer.sh | sha256sum --check --status
  env UV_INSTALL_DIR=${root}/tools UV_NO_MODIFY_PATH=1 sh uv-installer.sh >/dev/null
fi
if [ ! -x .venv/bin/python ]; then
  tools/uv venv --python ${skill.python} .venv >/dev/null
fi
.venv/bin/python -c 'import sys; assert sys.version_info >= (3, 12)'
`;
  await computer.files.uploadFile(Buffer.from(script), `${root}/prepare.sh`, 10);
  const prepared = await computer.shell.executeCommand(`bash ${root}/prepare.sh`, undefined, undefined, 180);
  if (prepared.exitCode !== 0) return { prepared: false as const, code: "preparation_failed" as const,
    message: "Skill preparation failed. Check computer access, Python downloads and public source availability." };
  return {
    prepared: true as const, name: skill.slug, commit: skill.commit,
    requestPath: `${root}/request.json`, outputDirectory: `${root}/run`,
    command: `env -i PATH=/usr/bin:/bin ${root}/.venv/bin/python ${root}/launcher.py ${root}/source/${skill.entrypoint} ${root}/request.json ${root}/run`,
    message: "Write the data-only request to requestPath, then execute command through bash. Credentials and arbitrary shell commands are unsupported."
  };
}
