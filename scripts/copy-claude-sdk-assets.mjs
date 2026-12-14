import { chmod, cp, mkdir, readdir } from "node:fs/promises";
import { eveServerFunctions } from "./eve-server-functions.mjs";

/**
 * The Claude Agent SDK runs a native `claude` binary from a platform package
 * that it finds at runtime with require.resolve. Nitro bundles the SDK's
 * JavaScript into Eve's server function but cannot trace that lookup, so the
 * SDK and every installed platform package are copied beside the server entry.
 * The build host installs its own platform's package (linux-x64 on Vercel),
 * which is the one the function runs on.
 */
const root = new URL("../", import.meta.url);
const scope = new URL("node_modules/@anthropic-ai/", root);
const packages = (await readdir(scope)).filter((name) => name === "claude-agent-sdk" || name.startsWith("claude-agent-sdk-"));
if (!packages.includes("claude-agent-sdk")) throw new Error("@anthropic-ai/claude-agent-sdk is not installed.");
if (packages.length === 1) throw new Error("No @anthropic-ai/claude-agent-sdk platform package is installed; it holds the claude binary.");

for (const server of await eveServerFunctions(root)) {
  for (const name of packages) {
    const destination = new URL(`node_modules/@anthropic-ai/${name}/`, server);
    await mkdir(destination, { recursive: true });
    await cp(new URL(`${name}/`, scope), destination, { recursive: true });
    if (name !== "claude-agent-sdk") {
      const binary = new URL(name.endsWith("win32-x64") || name.endsWith("win32-arm64") ? "claude.exe" : "claude", destination);
      await chmod(binary, 0o755);
    }
  }
}
