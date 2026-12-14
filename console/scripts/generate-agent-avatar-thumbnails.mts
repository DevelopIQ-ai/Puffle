// Run from the repo root: console/node_modules/.bin/tsx --tsconfig console/tsconfig.json console/scripts/generate-agent-avatar-thumbnails.mts
// Requires ImageMagick's `convert`. Lists and chips draw an avatar a few dozen
// pixels wide, so they load these small bodies instead of the full-size art.
// Run it again after changing any body under public/avatars/automation.
import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_AVATAR_PALETTE, AGENT_AVATAR_SHAPE_PICKER, AGENT_AVATAR_SMALL_BODY_WIDTH,
  automationAgentAvatarBodyPath, automationAgentAvatarSmallBodyPath,
} from "../../agent/lib/automation-agent-avatar-art.ts";

const file = (path: string) => fileURLToPath(new URL(`../public${path}`, import.meta.url));
for (const shape of AGENT_AVATAR_SHAPE_PICKER) {
  for (const tone of Object.keys(AGENT_AVATAR_PALETTE) as (keyof typeof AGENT_AVATAR_PALETTE)[]) {
    const destination = file(automationAgentAvatarSmallBodyPath(tone, shape));
    await mkdir(dirname(destination), { recursive: true });
    const result = spawnSync("convert", [
      file(automationAgentAvatarBodyPath(tone, shape)), "-filter", "Lanczos", "-resize", `${AGENT_AVATAR_SMALL_BODY_WIDTH}x`,
      "-quality", "82", "-define", "webp:alpha-quality=90", destination,
    ], { encoding: "utf8" });
    if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr);
  }
}
