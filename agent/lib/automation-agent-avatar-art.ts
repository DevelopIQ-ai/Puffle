import type { AgentAvatarShape, AgentAvatarTone } from "@puffle/memory";

// Saved identity slots, in stored order. The first eight are the clearly different hues new agents are given.
export const AGENT_AVATAR_PALETTE = {
  coral: { body: "red", color: "#ff2424" },
  tangerine: { body: "orange", color: "#ff7a00" },
  citron: { body: "yellow", color: "#ffdc00" },
  mint: { body: "green", color: "#18cc4e" },
  aqua: { body: "teal", color: "#0accc6" },
  cobalt: { body: "blue", color: "#2483ff" },
  violet: { body: "purple", color: "#9c1aeb" },
  rose: { body: "magenta", color: "#f400a1" },
  pink: { body: "pink", color: "#ff99c4" },
  black: { body: "black", color: "#4a4157" },
  white: { body: "white", color: "#c9cdd6" },
  brown: { body: "brown", color: "#a3592f" },
  lime: { body: "lime", color: "#a6e517" },
  sky: { body: "sky", color: "#2fbfff" },
} as const satisfies Record<AgentAvatarTone, { body: string; color: string }>;

/**
 * Every character, in picker order. A character drawn smaller to fit its ears
 * or tail moves the face with it: `scale`, `x` and `y` place the puffle's face
 * on that character's eyes, in the avatar's viewBox units.
 */
export const AGENT_AVATAR_SHAPE_FRAMES = {
  puffle: { scale: 1, x: 0, y: 0 },
  bear: { scale: 1.0, x: 0.0, y: 0.0 },
  cat: { scale: 1.0, x: 0.0, y: 0.0 },
  bunny: { scale: 0.8186, x: 144.8, y: 253.5 },
  fox: { scale: 0.8533, x: 23.2, y: 166.1 },
  frog: { scale: 1.0, x: 0.0, y: 0.0 },
  ghost: { scale: 0.9643, x: 33.8, y: 24.5 },
  robot: { scale: 0.8954, x: 72.2, y: 137.4 },
  octopus: { scale: 0.9056, x: 71.0, y: 18.1 },
} as const satisfies Record<AgentAvatarShape, { scale: number; x: number; y: number }>;

export const AGENT_AVATAR_SHAPE_PICKER = Object.keys(AGENT_AVATAR_SHAPE_FRAMES) as AgentAvatarShape[];

/** An agent's identity path. Matches agentAvatarPath in @puffle/memory. */
export function automationAgentAvatarPath(tone: AgentAvatarTone, shape: AgentAvatarShape = "puffle") {
  return shape === "puffle" ? `/avatars/automation/v4/${tone}.png` as const : `/avatars/automation/shapes/${shape}/${tone}.png` as const;
}

export function automationAgentAvatarBodyPath(tone: AgentAvatarTone, shape: AgentAvatarShape = "puffle"): string {
  return shape === "puffle"
    ? `/avatars/automation/v3/${AGENT_AVATAR_PALETTE[tone].body}.webp`
    : `/avatars/automation/shapes/${shape}/${tone}.webp`;
}

/** How wide the small bodies are, in image pixels. Sharp up to half this many CSS pixels on a dense screen. */
export const AGENT_AVATAR_SMALL_BODY_WIDTH = 96;

/** The same body a few kilobytes small, for rows and chips. Made by console/scripts/generate-agent-avatar-thumbnails.mts. */
export function automationAgentAvatarSmallBodyPath(tone: AgentAvatarTone, shape: AgentAvatarShape = "puffle"): string {
  return `/avatars/automation/small/${shape}/${tone}.webp`;
}

const SAVED_PATH = /^\/avatars\/automation\/(?:v[24]|shapes\/([a-z]+))\/([a-z]+)\.png$/u;

/** The tone a saved path names; v2 is the path deleted agents' older replies were saved with. */
export function agentAvatarTone(path?: string): AgentAvatarTone {
  const tone = SAVED_PATH.exec(path ?? "")?.[2];
  return tone !== undefined && Object.hasOwn(AGENT_AVATAR_PALETTE, tone) ? tone as AgentAvatarTone : "coral";
}

/** The character a saved path names; every path from before characters is a puffle. */
export function agentAvatarShape(path?: string): AgentAvatarShape {
  const shape = SAVED_PATH.exec(path ?? "")?.[1];
  return shape !== undefined && Object.hasOwn(AGENT_AVATAR_SHAPE_FRAMES, shape) ? shape as AgentAvatarShape : "puffle";
}

export function agentAvatarColor(path?: string): string {
  return AGENT_AVATAR_PALETTE[agentAvatarTone(path)].color;
}

/** The tones a person can pick from, in colour-wheel order. */
export const AGENT_AVATAR_PICKER: readonly AgentAvatarTone[] = [
  "coral", "tangerine", "citron", "lime", "mint", "aqua", "sky", "cobalt", "violet", "rose", "pink", "brown", "black", "white",
];
