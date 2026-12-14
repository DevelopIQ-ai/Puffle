import { access, readFile, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Eve bundles its server with nitro and ships no node_modules, so a package the
 * runtime must find on disk is copied beside each server entry after
 * `eve build`. On Vercel, eve stamps every hosted build under
 * .eve/builds/<id>/output/functions/ and that stamped tree is what deploys; the
 * service output's own functions/ carries auxiliary bundles such as durable
 * workflows. Locally the build is .output/ with a nitro.json manifest.
 *
 * @param {URL} root the repository root, as a directory URL
 * @returns {Promise<URL[]>} every server function directory, as directory URLs
 */
export async function eveServerFunctions(root) {
  const internalOutput = process.env.EVE_INTERNAL_BUILD_OUTPUT_DIRECTORY;
  if (internalOutput) {
    const output = pathToFileURL(`${resolve(fileURLToPath(root), internalOutput)}${sep}`);
    const found = [];
    async function scan(directory) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const child = new URL(`${entry.name}/`, directory);
        if (!entry.name.endsWith(".func")) {
          await scan(child);
          continue;
        }
        try {
          await access(new URL("index.mjs", child));
          found.push(child);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          // Functions without Eve's server entry do not run the agent.
        }
      }
    }
    for (const directory of [new URL("functions/", output), new URL(".eve/builds/", root)]) {
      try {
        await scan(directory);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        // A root absent from this build shape contributes no functions.
      }
    }
    if (found.length === 0) throw new Error("Expected at least one Eve server function.");
    return found;
  }

  const output = new URL(".output/", root);
  const manifest = JSON.parse(await readFile(new URL("nitro.json", output), "utf8"));
  if (typeof manifest.serverEntry !== "string" || manifest.serverEntry.length === 0) {
    throw new Error("Eve build metadata does not declare a server entry.");
  }
  const entry = new URL(manifest.serverEntry, output);
  if (!entry.href.startsWith(output.href)) throw new Error("Eve server entry must remain inside the build output.");
  return [new URL("./", entry)];
}
