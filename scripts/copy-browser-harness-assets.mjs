import { access, cp, mkdir, readFile, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXECUTABLE_SKILLS } from "../agent/lib/executable-skills.ts";

const root = new URL("../", import.meta.url);
const source = new URL("agent/skills/browser_harness/assets/", root);
const internalOutput = process.env.EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY;
let destinations;
if (internalOutput) {
  const output = pathToFileURL(`${resolve(fileURLToPath(root), internalOutput)}${sep}`);
  // Eve stamps each hosted build under .eve/builds/<id>/output/functions/, and
  // that stamped tree is what Vercel deploys as the function; the service
  // output's own functions/ directory carries auxiliary bundles like durable
  // workflows. Both roots get scanned so the assets land in every bundle that
  // ships a provisioner.
  const scanRoots = [new URL("functions/", output), new URL(".eve/builds/", root)];
  const serverFunctions = [];
  async function collectFunctions(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = new URL(`${entry.name}/`, directory);
      if (!entry.name.endsWith(".func")) {
        await collectFunctions(child);
        continue;
      }
      try {
        await access(new URL("index.mjs", child));
        serverFunctions.push(child);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        // Functions without Eve's server entry do not run the provisioner.
      }
    }
  }
  for (const scanRoot of scanRoots) {
    try {
      await collectFunctions(scanRoot);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      // A root absent from this build shape contributes no functions.
    }
  }
  if (serverFunctions.length === 0) {
    throw new Error("Expected at least one Eve server function.");
  }
  // Durable workflow functions are separate deployment bundles with their own
  // copy of the provisioner, so each needs assets beside its server entry.
  destinations = serverFunctions.map(directory => new URL("harness/", directory));
} else {
  const output = new URL(".output/", root);
  const manifest = JSON.parse(await readFile(new URL("nitro.json", output), "utf8"));
  if (typeof manifest.serverEntry !== "string" || manifest.serverEntry.length === 0) {
    throw new Error("Eve build metadata does not declare a server entry.");
  }
  const serverEntry = new URL(manifest.serverEntry, output);
  if (!serverEntry.href.startsWith(output.href)) {
    throw new Error("Eve server entry must remain inside the build output.");
  }
  destinations = [new URL("harness/", serverEntry)];
}

for (const destination of destinations) {
  await mkdir(destination, { recursive: true });
  for (const name of ["install_browser_harness.sh", "pyproject.toml", "uv.lock", "agent_helpers.py"]) {
    await cp(new URL(name, source), new URL(name, destination));
  }
  // Executable skills share the same server bundle placement as the harness.
  for (const skill of EXECUTABLE_SKILLS) {
    const skillRuntime = new URL(`../skill-runtime/${skill.slug}/`, destination);
    await mkdir(skillRuntime, { recursive: true });
    await cp(new URL(`agent/skills/${skill.slug}/assets/launcher.py`, root), new URL("launcher.py", skillRuntime));
  }
  const repositoryRuntime = new URL("../skill-runtime/repository_skills/", destination);
  await mkdir(repositoryRuntime, { recursive: true });
  for (const name of ["runner.py", "puffle_executor.py", "client.mjs"]) {
    await cp(new URL(`agent/skills/repository_skills/assets/${name}`, root), new URL(name, repositoryRuntime));
  }
}
