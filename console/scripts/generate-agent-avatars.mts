// Run from the repo root: console/node_modules/.bin/tsx --tsconfig console/tsconfig.json console/scripts/generate-agent-avatars.mts
// Requires ImageMagick's `convert`. PNGs are static happy faces for Slack;
// bodies, colors and face geometry are shared with the interactive console.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AGENT_AVATAR_PALETTE, automationAgentAvatarBodyPath } from "../../agent/lib/automation-agent-avatar-art.ts";
import { AgentAvatarFace } from "../src/components/console/agent-avatar-face.tsx";

const directory = await mkdtemp(join(tmpdir(), "puffle-agent-avatars-"));
try {
  const face = renderToStaticMarkup(createElement("svg", {
    xmlns: "http://www.w3.org/2000/svg", width: 1592, height: 1529, viewBox: "0 0 1592 1529",
  }, createElement(AgentAvatarFace, { mood: "happy", className: "" })));
  const facePath = join(directory, "face.svg");
  await writeFile(facePath, face);
  for (const tone of Object.keys(AGENT_AVATAR_PALETTE) as (keyof typeof AGENT_AVATAR_PALETTE)[]) {
    const source = fileURLToPath(new URL(`../public${automationAgentAvatarBodyPath(tone)}`, import.meta.url));
    const destination = source.replace(/\.webp$/u, ".png");
    const output = join(directory, `${tone}.png`);
    const result = spawnSync("convert", [source, "-resize", "1592x1529!", "-background", "none", facePath, "-compose", "over", "-composite", "-resize", "256x256", "-gravity", "center", "-background", "none", "-extent", "256x256", `PNG32:${output}`], { encoding: "utf8" });
    if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr);
    const bytes = await readFile(output);
    if (process.argv.includes("--check")) {
      // ImageMagick timestamps vary; compare decoded pixels instead of file bytes.
      const comparison = spawnSync("compare", ["-metric", "AE", output, destination, "null:"], { encoding: "utf8" });
      if (comparison.error || comparison.status !== 0) throw new Error(`Stale avatar: ${destination}. Regenerate with this script.`);
    } else {
      await writeFile(destination, bytes);
    }
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
