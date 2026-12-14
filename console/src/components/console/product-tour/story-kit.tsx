"use client";

import { memo, useCallback, useEffect, useId, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { useReducedMotion } from "motion/react";
import { PointerIcon } from "@/components/ui/icons";

import { PuffleMark } from "@/components/puffle-mark";
import { cn } from "@/lib/utils";

/**
 * ============================================================================
 * EXPERIMENT: THE STORY KIT, what a tip's short story is drawn with
 * ============================================================================
 * A story is a few scenes played one after another on a 262 by 136 stage, the
 * size a tip gives its motion, over the LED panel from the Figma frame.
 *
 * Every frame is drawn from one number, the time into the story, the way a
 * video is: `defineStory` lays the scenes out in time, `StoryFrame` draws the
 * frame at `t`, and `StoryMotion` plays a story in a tip on a loop. A story
 * file only writes its scenes: `welcome-story.tsx`, `computer-story.tsx`,
 * `plugins-story.tsx`, `skills-story.tsx`.
 *
 * Stories keep their own colours in light and dark mode alike, the way a
 * video would.
 * ============================================================================
 */

// ---- The stage ----------------------------------------------------------------

/** The width and height a story is drawn at. */
export const STORY_WIDTH = 262;
export const STORY_HEIGHT = 136;
export const CENTRE_X = STORY_WIDTH / 2;
export const CENTRE_Y = STORY_HEIGHT / 2;

/** Absolutely placed around a centre point. */
export function centredAt(x: number, y: number, width: number, height: number): CSSProperties {
  return { position: "absolute", left: x - width / 2, top: y - height / 2, width, height };
}

// ---- The look -------------------------------------------------------------------

export const INK = "#0d1b3e";
/** A muted slate: the line under a title on the story's own cards. */
export const SLATE = "#6b7590";
export const ACCENT = "#2f5bea";
export const ACCENT_LIGHT = "#7aa2ff";
export const TILE = "#ffffff";
export const TILE_BORDER = "rgba(13, 27, 62, 0.10)";
export const TILE_SHADOW = "0 10px 24px -12px rgba(13, 27, 62, 0.35)";

// ---- The surface: an LED panel ------------------------------------------------
// From the Figma frame "Group 1178" (Puffle, node 3391:2): a surface lit from
// below, and over it a matrix of small rounded squares, 5px every 8px with 1px
// corners. The squares stand out where the surface is deep and dissolve into
// the light at the bottom. The colours below were sampled from that frame,
// top to bottom; the day panel is the same light falling on white.

type Stops = readonly (readonly [offset: number, colour: string])[];

export interface Panel {
  /** The surface, top to bottom. It shows between the squares. */
  surface: Stops;
  /** The squares, top to bottom. */
  cells: Stops;
}

/** A story's own surface: white, warming to a soft blue at the bottom, its squares a faint blue tint. */
export const DAY_PANEL: Panel = {
  surface: [[0, "#f8faff"], [0.2, "#f3f6ff"], [0.4, "#eaefff"], [0.6, "#dee6ff"], [0.8, "#cfdaff"], [1, "#bccbff"]],
  cells: [[0, "#e0e7fc"], [0.2, "#e2e9fd"], [0.4, "#e0e7fe"], [0.6, "#d9e2fe"], [0.8, "#cdd9ff"], [1, "#bccbff"]]
};

/** Exactly the Figma frame: deep navy rising to a bright blue. */
export const NIGHT_PANEL: Panel = {
  surface: [[0, "#010a28"], [0.2, "#020f36"], [0.4, "#07184d"], [0.6, "#0e266d"], [0.8, "#183998"], [1, "#244dca"]],
  cells: [[0, "#0d2751"], [0.2, "#0c234e"], [0.4, "#0e2558"], [0.6, "#122d6f"], [0.8, "#1b3b97"], [1, "#244dc9"]]
};

/** A square's side and its corner, as parts of the step from one square to the next. */
const CELL_SIZE = 5 / 8;
const CELL_CORNER = 1 / 8;
/** The Figma frame's own step, 8px across 1736px, at the stage's width. */
const FIGMA_PITCH = (8 / 1_736) * STORY_WIDTH;
/** The smallest step that still reads as squares on screen, in px. Finer, and they blur into a tint. */
const SMALLEST_PITCH = 4;

/** The step between squares on a stage magnified `zoom` times: the Figma's own when big, never finer than reads. */
function panelPitch(zoom: number): number {
  return Math.max(FIGMA_PITCH, SMALLEST_PITCH / zoom);
}

/** How far a panel runs past the stage on every side, in px. */
const PANEL_BLEED = 1;
/** The stage and that margin around it, as an SVG rect's place and size. */
const BLED_STAGE = { x: -PANEL_BLEED, y: -PANEL_BLEED, width: STORY_WIDTH + 2 * PANEL_BLEED, height: STORY_HEIGHT + 2 * PANEL_BLEED };

/** One panel: the surface, and the squares masked over it, drawn as vectors so they stay crisp at any size. */
export const LedPanel = memo(function LedPanel({ panel, pitch }: { panel: Panel; pitch: number }) {
  const id = useId().replace(/[^\w-]/g, "");
  const cell = pitch * CELL_SIZE;
  // Centred, so the squares at either edge are cut alike.
  const offset = (length: number) => (length - (Math.floor((length + pitch - cell) / pitch) * pitch - (pitch - cell))) / 2;
  const stops = (list: Stops) => list.map(([at, colour]) => <stop key={at} offset={at} stopColor={colour} />);
  // A layer of its own, drawn once, so what moves over it never makes it draw
  // again. It runs past the stage on every side, so the frame's rounded edge
  // is the only edge: a panel under it never shows through where that edge
  // falls part way across a pixel.
  return (
    <svg
      className="absolute"
      preserveAspectRatio="none"
      style={{ inset: -PANEL_BLEED, width: `calc(100% + ${2 * PANEL_BLEED}px)`, height: `calc(100% + ${2 * PANEL_BLEED}px)`, willChange: "transform" }}
      viewBox={`${-PANEL_BLEED} ${-PANEL_BLEED} ${STORY_WIDTH + 2 * PANEL_BLEED} ${STORY_HEIGHT + 2 * PANEL_BLEED}`}
    >
      <defs>
        <linearGradient id={`${id}-surface`} x1="0" x2="0" y1="0" y2="1">
          {stops(panel.surface)}
        </linearGradient>
        <linearGradient id={`${id}-cells`} x1="0" x2="0" y1="0" y2="1">
          {stops(panel.cells)}
        </linearGradient>
        <pattern height={pitch} id={`${id}-grid`} patternUnits="userSpaceOnUse" width={pitch} x={offset(STORY_WIDTH)} y={offset(STORY_HEIGHT)}>
          <rect fill="#fff" height={cell} rx={pitch * CELL_CORNER} width={cell} />
        </pattern>
        <mask id={`${id}-squares`}>
          <rect fill={`url(#${id}-grid)`} {...BLED_STAGE} />
        </mask>
      </defs>
      <rect fill={`url(#${id}-surface)`} {...BLED_STAGE} />
      <rect fill={`url(#${id}-cells)`} mask={`url(#${id}-squares)`} {...BLED_STAGE} />
    </svg>
  );
});

// ---- Motion, as plain arithmetic --------------------------------------------

export type Ease = (progress: number) => number;
export const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
export const linear: Ease = (x) => x;
export const easeInOut: Ease = (x) => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);
/** Slower out of rest and into it than `easeInOut`: a camera move. */
export const easeInOutCubic: Ease = (x) => (x < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);
export const outExpo: Ease = (x) => (x >= 1 ? 1 : 1 - 2 ** (-10 * x));
export const outCubic: Ease = (x) => 1 - (1 - x) ** 3;
/** Overshoots its mark and settles back, like a spring. */
export const outBack = (overshoot = 1.70158): Ease => (x) => 1 + (overshoot + 1) * (x - 1) ** 3 + overshoot * (x - 1) ** 2;
export const POP = outBack();
export const BOUNCE = outBack(2.4);
/** Starts from rest, gathers speed, and rocks a little past its mark before settling: a block tipping over. */
const ROLL_OVERSHOOT = 1.2;
export const ROLL: Ease = (x) => outBack(ROLL_OVERSHOOT)(x * x);
/** How far through `ROLL` it first lands on its mark, before rocking past. */
export const ROLL_LANDS = Math.sqrt(1 - ROLL_OVERSHOOT / (ROLL_OVERSHOOT + 1));

/** A knock that rings out: 0 at `ms` after the hit, a swing, then smaller ones, dying away. */
export function wobble(ms: number): number {
  return ms <= 0 ? 0 : Math.exp(-ms / 130) * Math.sin(ms / 52);
}

/** How far through a movement that starts at `start` and lasts `ms`, eased, from 0 to 1. */
export function along(t: number, start: number, ms: number, ease: Ease = linear): number {
  return ease(clamp01((t - start) / ms));
}

/** From `from` to `to`, `progress` of the way. */
export function mix(from: number, to: number, progress: number): number {
  return from + (to - from) * progress;
}

/** A value through keyframes: what it is at each time in `at`, eased between them. */
export function keyframes(t: number, at: readonly number[], values: readonly number[], ease: Ease = easeInOut): number {
  if (t <= at[0]!) return values[0]!;
  for (let index = 1; index < at.length; index += 1) {
    if (t <= at[index]!) return mix(values[index - 1]!, values[index]!, ease((t - at[index - 1]!) / (at[index]! - at[index - 1]!)));
  }
  return values.at(-1)!;
}

/** A click at `at`: 0 at rest, 1 held down, then just under 0 as it springs back up a hair past rest. */
export function clickAt(t: number, at: number): number {
  return along(t, at, 80, outCubic) * (1 - along(t, at + 100, 320, outBack(1.8)));
}

/** A line of words that pops in at `appear`, coming up `distance` px into focus, and blurs away when the next one comes at `next`. */
export function poppingLine(t: number, appear: number, next: number | null, distance = 14): CSSProperties {
  const pop = along(t, appear, 450, POP);
  const sharpen = along(t, appear, 250);
  const leave = next === null ? 0 : along(t, next, 180);
  return {
    opacity: Math.min(along(t, appear, 200), 1 - leave),
    transform: `translateY(${mix(distance, 0, pop) - distance * leave}px) scale(${mix(0.92, 1, pop) + 0.04 * leave})`,
    filter: `blur(${mix(6, 0, sharpen) + 6 * leave}px)`
  };
}

/** `text` as typed from `at`, over `ms`: the characters shown so far. */
export function typed(t: number, text: string, at: number, ms: number): string {
  return text.slice(0, Math.round(text.length * clamp01((t - at) / ms)));
}

/** A piece of a page settling into place at `delay`: fading in as it comes up the last few px. */
export function settle(t: number, delay: number): CSSProperties {
  const shown = along(t, delay, 380, outCubic);
  return { opacity: shown, transform: `translateY(${6 * (1 - shown)}px)` };
}

/** Between two `#rrggbb` colours, `progress` of the way. */
export function mixColour(from: string, to: string, progress: number): string {
  const channel = (colour: string, at: number) => Number.parseInt(colour.slice(at, at + 2), 16);
  const mixed = [1, 3, 5].map((at) => Math.round(mix(channel(from, at), channel(to, at), clamp01(progress))));
  return `#${mixed.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
}

// ---- The viewer's cursor ----------------------------------------------------------

/** The viewer's cursor, named "you", the way a shared canvas shows who is pointing. Placed and moved by `style`. */
export function StoryCursor({ colour, labelColour, style }: { colour: string; labelColour: string; style: CSSProperties }) {
  return (
    <span className="absolute flex items-start gap-1" style={style}>
      <PointerIcon style={{ width: 16, height: 16, color: colour, fill: colour }} />
      <span
        className="rounded-full font-medium"
        style={{ marginTop: 12, padding: "1px 6px", fontSize: 9, lineHeight: "12px", letterSpacing: "normal", backgroundColor: colour, color: labelColour }}
      >
        you
      </span>
    </span>
  );
}

/**
 * The viewer's cursor as a story working a page draws it: big and lifted off
 * the page, its tip on (`x`, `y`), pressed by `press` from `clickAt`, and
 * leaning `lean` degrees the way a hand moving it would.
 */
export function YouCursor({ x, y, press, shown, lean = 0 }: { x: number; y: number; press: number; shown: number; lean?: number }) {
  return (
    <StoryCursor
      colour={ACCENT}
      labelColour="#ffffff"
      style={{
        left: 0,
        top: 0,
        opacity: shown,
        transformOrigin: "2px 2px",
        filter: "drop-shadow(0 6px 5px rgba(13, 27, 62, 0.3))",
        transform: `translate(${x - 2}px, ${y - 2}px) rotate(${lean}deg) scale(${1.2 * (1 - 0.14 * press)})`
      }}
    />
  );
}

// ---- A console page, in space -------------------------------------------------------

/** The console's own colours, light, for the pages a story draws after it. A story keeps them in both themes. */
export const CONSOLE = {
  text: "#3f3f3f", // --puffle-text
  muted: "#7a7979", // --puffle-text-muted
  border: "#eaeaea", // --puffle-border
  borderStrong: "#cdcdcd", // --puffle-border-strong, under the pointer
  tray: "#e9e9e9", // --puffle-tray
  chip: "#f3f3f3", // --puffle-chip
  chipPressed: "#e0e0e0", // a chip held down, a shade a story adds so a click reads
  page: "#fcfcfc", // --puffle-page
  surface: "#ffffff", // --puffle-surface
  fill: "#3f3f3f", // --puffle-fill: the primary button
  fillHover: "#5c5c5c", // the primary button under the pointer, its fill at 85% on white
  fillPressed: "#2b2b2b", // the primary button held down
  fillEdge: "#1c1c1c" // the primary button's edge, raised off the page
} as const;

export interface KeyState {
  /** How far it is lit as hover lights it. */
  hover: number;
  /** How far it is held down, from `clickAt`. */
  press: number;
  /** How far the ripple from the click has spread. */
  ripple: number;
}

/**
 * The console's primary button, raised off the page like a key on its darker
 * edge. Clicked, it goes down onto its edge and darkens, a ripple spreads from
 * `clickPoint` (from its top left, in px), and it springs back up a hair past
 * rest before it settles.
 */
export function PrimaryKey({ hover, press, ripple, clickPoint, children }: KeyState & { clickPoint: { x: number; y: number }; children: ReactNode }) {
  const edge = 3 * (1 - press);
  return (
    <span
      className="relative flex items-center gap-1 overflow-hidden font-medium"
      style={{
        height: 26,
        padding: "0 10px",
        borderRadius: 8,
        backgroundColor: mixColour(mixColour(CONSOLE.fill, CONSOLE.fillHover, hover), CONSOLE.fillPressed, Math.max(0, press)),
        color: "#ffffff",
        fontSize: 11,
        transform: `translateY(${3 - edge}px)`,
        boxShadow: `0 ${edge}px 0 ${CONSOLE.fillEdge}, 0 ${2 + 2 * edge}px ${6 + 3 * edge}px -2px rgba(13, 27, 62, 0.45)`
      }}
    >
      {children}
      {ripple > 0 && ripple < 1 && (
        <span
          className="pointer-events-none absolute rounded-full bg-white"
          style={{
            left: clickPoint.x - 40,
            top: clickPoint.y - 40,
            width: 80,
            height: 80,
            opacity: 0.35 * (1 - ripple),
            transform: `scale(${ripple})`
          }}
        />
      )}
    </span>
  );
}

/** The depth a page in space is seen with, in px. */
const PERSPECTIVE = 520;

/**
 * A camera on a page drawn at the console's own size: the point of the page
 * it centres on the stage, how big it shows the page, and how far the page is
 * turned about each axis, in degrees.
 */
export interface Camera {
  focusX: number;
  focusY: number;
  scale: number;
  turnX: number;
  turnY: number;
  tilt: number;
}

/** How far a page rising into the frame still has to come: down by `lift` px and tipped back by `tip` degrees. */
export interface Rise {
  lift: number;
  tip: number;
}
const RISEN: Rise = { lift: 0, tip: 0 };

/** A page rising into the frame from below over 800 ms, tipped back, coming up to face the camera. */
export function riseAt(t: number): Rise {
  const below = 1 - along(t, 0, 800, outCubic);
  return { lift: 150 * below, tip: 22 * below };
}

/**
 * The camera as a transform for a page placed at the stage's top left, with
 * its origin there, inside `PageInSpace`, and `rise` on top of it.
 */
export function cameraTransform(c: Camera, rise: Rise = RISEN): string {
  return `translate3d(${CENTRE_X}px, ${CENTRE_Y + rise.lift}px, 0) rotateX(${c.turnX + rise.tip}deg) rotateY(${c.turnY}deg) rotateZ(${c.tilt}deg) scale(${c.scale}) translate(${-c.focusX}px, ${-c.focusY}px)`;
}

/**
 * Where the point (`x`, `y`) of the page, `z` px off it toward the camera,
 * lands on the stage through `cameraTransform`: the same steps in the same
 * order, then the perspective about the stage's middle. A cursor aims with it.
 */
export function project(c: Camera, x: number, y: number, z = 0, rise: Rise = RISEN): readonly [x: number, y: number] {
  const r = Math.PI / 180;
  const u = (x - c.focusX) * c.scale;
  const v = (y - c.focusY) * c.scale;
  const u1 = u * Math.cos(c.tilt * r) - v * Math.sin(c.tilt * r);
  const v1 = u * Math.sin(c.tilt * r) + v * Math.cos(c.tilt * r);
  const x2 = u1 * Math.cos(c.turnY * r) + z * Math.sin(c.turnY * r);
  const z2 = -u1 * Math.sin(c.turnY * r) + z * Math.cos(c.turnY * r);
  const a = (c.turnX + rise.tip) * r;
  const y3 = v1 * Math.cos(a) - z2 * Math.sin(a);
  const z3 = v1 * Math.sin(a) + z2 * Math.cos(a);
  const k = PERSPECTIVE / (PERSPECTIVE - z3);
  return [CENTRE_X + x2 * k, CENTRE_Y + (rise.lift + y3) * k];
}

/** A page in space: its rounded edge and the shadow it casts. */
export const PAGE_SHELL: CSSProperties = {
  borderRadius: 14,
  border: "1px solid rgba(13, 27, 62, 0.08)",
  boxShadow: "0 30px 60px -24px rgba(13, 27, 62, 0.5)"
};

/**
 * A piece of a page dealt like a card, `away` from 1 in flight to 0 landed: it
 * comes from below, to the left and nearer the camera, tipped up, and lands
 * flat `z` px off the page, its shadow fading by `raised` as it does.
 */
export function dealt(away: number, z: number, raised: number): CSSProperties {
  return {
    boxShadow: `0 ${4 + 14 * raised}px ${10 + 16 * raised}px -10px rgba(13, 27, 62, ${0.22 * raised})`,
    transform: `translate3d(${-36 * away}px, ${28 * away}px, ${z + 60 * away}px) rotateX(${16 * away}deg)`
  };
}

/** The stage seen in depth, for a page in space and the things laid on it. */
export function PageInSpace({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-0" style={{ perspective: PERSPECTIVE }}>
      {children}
    </div>
  );
}

// ---- The last word, on the deep blue panel ----------------------------------------

/**
 * A story's last word: the stage turns to the deep blue panel, opening from
 * the middle the way the welcome story's turn does, and the line comes up on
 * it a line at a time. `Lit` picks out a word in it. A `mark` comes up over
 * the line just before it.
 */
export function NightLines({ t, pitch, lines, mark }: SceneProps & { lines: readonly ReactNode[]; mark?: ReactNode }) {
  const reveal = along(t, 0, 500, outExpo);
  const markUp = along(t, 80, 450, POP);
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center" style={{ clipPath: `circle(${mix(0, 150, reveal)}% at 50% 50%)` }}>
      <LedPanel panel={NIGHT_PANEL} pitch={pitch} />
      {mark !== undefined && (
        <div className="relative" style={{ marginBottom: 6, opacity: along(t, 80, 200), transform: `translateY(${mix(10, 0, markUp)}px) scale(${mix(0.8, 1, markUp)})` }}>
          {mark}
        </div>
      )}
      {lines.map((line, index) => {
        const delay = 180 + 150 * index;
        const up = along(t, delay, 450, POP);
        return (
          <p
            className="relative font-semibold"
            key={index}
            style={{ color: "#ffffff", fontSize: 19, lineHeight: "24px", letterSpacing: "-0.02em", opacity: along(t, delay, 200), transform: `translateY(${mix(10, 0, up)}px)` }}
          >
            {line}
          </p>
        );
      })}
    </div>
  );
}

export function PuffleOutline({ t, size = 30 }: { t: number; size?: number }) {
  return <PuffleMark height={(size * 582) / 570} width={size} style={{ opacity: along(t, 80, 700, outCubic) }} />;
}

/** A word picked out in a line on the deep blue panel. */
export function Lit({ children }: { children: ReactNode }) {
  return <span style={{ color: ACCENT_LIGHT }}>{children}</span>;
}

// ---- A story ------------------------------------------------------------------

export interface SceneProps {
  /** The time into the scene, in ms. */
  t: number;
  /** The step between the panel's squares. */
  pitch: number;
}

export interface StoryScene {
  id: string;
  /** What it shows, in a few words. */
  label: string;
  /** When it starts and ends, in ms into the story. */
  start: number;
  end: number;
  View: ComponentType<SceneProps>;
  /**
   * How long it fades in over the scene before it, and out over the one after,
   * in ms. A scene that makes its own entrance, rising into the frame, say,
   * fades in over 0; the one it covers can stay a while longer underneath.
   * Two scenes that draw the same picture where they meet can both use 0, and
   * hand over without a seam.
   */
  fadeIn?: number;
  fadeOut?: number;
}

export interface Story {
  /** Every scene, in order, with when it plays. The last one holds once it is done. */
  scenes: readonly StoryScene[];
  /** How long it runs, in ms. */
  ms: number;
  /** When the light from below starts to rise, in ms into the story. */
  lightRises: number;
  /** The panel behind every scene, and the one a loop fades to between plays. */
  panel: Panel;
  /** The frame reduced motion shows, still, in ms into the story. */
  poster: number;
}

/**
 * A story from its scenes and how long each plays, the light from below rising
 * with the scene `lightRisesWith`, over `panel`: the day panel unless a story
 * set at night asks for the night one. Reduced motion shows the frame at
 * `poster` ms, the last one unless the story's point is made earlier.
 */
export function defineStory(
  scenes: readonly (Omit<StoryScene, "start" | "end"> & { ms: number })[],
  { lightRisesWith, panel = DAY_PANEL, poster }: { lightRisesWith: string; panel?: Panel; poster?: number }
): Story {
  const timed = scenes.reduce<StoryScene[]>((list, { ms, ...scene }) => {
    const start = list.at(-1)?.end ?? 0;
    return [...list, { ...scene, start, end: start + ms }];
  }, []);
  const rises = timed.find((scene) => scene.id === lightRisesWith);
  if (rises === undefined) throw new Error(`No scene "${lightRisesWith}" for the light to rise with`);
  const ms = timed.at(-1)!.end;
  return { scenes: timed, ms, lightRises: rises.start, panel, poster: poster ?? ms };
}

// ---- The clock ----------------------------------------------------------------

/**
 * The most one frame moves a story on, in ms. A tab in the background draws no
 * frames, and the first one back would otherwise carry all the time away, so
 * the story would jump ahead or start over rather than carry on where it was.
 */
const MAX_FRAME_MS = 100;

/**
 * The time into a story `ms` long, moving while `playing`, at `speed`. At the
 * end it stops, or starts over with `loop`, after `rest` ms during which the
 * time runs on past the end. A tab in the background draws no frames, so the
 * story waits for it.
 */
export function useStoryClock({ ms, playing, speed = 1, loop = false, rest = 0 }: { ms: number; playing: boolean; speed?: number; loop?: boolean; rest?: number }): {
  t: number;
  seek: (t: number) => void;
  /** Moves the time by `ms` from where it is now, so quick steps add up. */
  seekBy: (ms: number) => void;
} {
  const [t, setT] = useState(0);
  const now = useRef(0);
  const seek = useCallback(
    (next: number) => {
      now.current = Math.min(ms, Math.max(0, next));
      setT(now.current);
    },
    [ms]
  );
  const seekBy = useCallback((by: number) => seek(now.current + by), [seek]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    const tick = (time: number) => {
      const next = now.current + Math.min(time - last, MAX_FRAME_MS) * speed;
      last = time;
      const end = loop ? ms + rest : ms;
      now.current = next >= end ? (loop ? 0 : ms) : next;
      setT(now.current);
      if (loop || now.current < ms) frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [loop, ms, playing, rest, speed]);

  return { t, seek, seekBy };
}

// ---- The frame ----------------------------------------------------------------

const SCENE_FADE_IN = 200;
const SCENE_FADE_OUT = 220;

/** Between plays in a tip: the last frame holds this long, then fades for `AGAIN_FADE_MS`, and the story starts over. */
const AGAIN_HOLD_MS = 1_000;
const AGAIN_FADE_MS = 300;

/** How much of a story still shows while it fades out to start again: 1 until then, 0 just before it does. */
function beforeAgain(story: Story, t: number): number {
  return 1 - along(t, story.ms + AGAIN_HOLD_MS, AGAIN_FADE_MS);
}

/**
 * The story at `t` ms in: the scene playing then, crossfading into the next.
 * `zoom` is how many times bigger than its 262 by 136 it shows on screen, so
 * the panel's squares keep a size that reads there.
 */
export function StoryFrame({ story, t, zoom = 1, className, style }: { story: Story; t: number; zoom?: number; className?: string; style?: CSSProperties }) {
  const pitch = panelPitch(zoom);
  // Clipped once, as one picture, rather than with overflow-hidden, which
  // clips each layer on its own and lets a light one under a dark one show
  // as a pale line along the rounded edge.
  return (
    <div
      aria-hidden="true"
      className={cn("relative rounded-[var(--puffle-radius-md)] select-none", className)}
      style={{ backgroundColor: story.panel.surface[0]![1], color: INK, clipPath: "inset(0 round var(--puffle-radius-md))", ...style }}
    >
      <Backdrop pitch={pitch} story={story} t={t} />
      {story.scenes.map((scene, index) => {
        const last = index === story.scenes.length - 1;
        const local = t - scene.start;
        const fadeIn = scene.fadeIn ?? SCENE_FADE_IN;
        const fadeOut = scene.fadeOut ?? SCENE_FADE_OUT;
        if (local < 0 || (!last && t > scene.end + fadeOut)) return null;
        const shownIn = index === 0 || fadeIn === 0 ? 1 : along(local, 0, fadeIn);
        const shownOut = last ? beforeAgain(story, t) : fadeOut === 0 ? 1 : 1 - along(t, scene.end, fadeOut);
        const opacity = Math.min(shownIn, shownOut);
        return (
          <div className="absolute inset-0" key={scene.id} style={{ opacity }}>
            <scene.View pitch={pitch} t={local} />
          </div>
        );
      })}
      {/* The panel's hairline edge, over everything, as in the Figma frame. */}
      <div className="pointer-events-none absolute inset-0 rounded-[inherit]" style={{ boxShadow: "inset 0 0 0 1px rgba(13, 27, 62, 0.08)" }} />
    </div>
  );
}

/** The story's panel, and the light from below it rising as the story comes good. */
function Backdrop({ story, t, pitch }: SceneProps & { story: Story }) {
  return (
    <>
      <LedPanel panel={story.panel} pitch={pitch} />
      <div
        className="absolute inset-0"
        style={{
          backgroundImage: "linear-gradient(to bottom, transparent 55%, rgba(47, 91, 234, 0.16))",
          opacity: keyframes(t, [story.lightRises, story.ms], [0, 1]) * beforeAgain(story, t)
        }}
      />
    </>
  );
}

// ---- In a tip -------------------------------------------------------------------

/** A story in a tip, played over and over, a second's rest between. Reduced motion shows its poster frame, still. */
export function StoryMotion({ story, className }: { story: Story; className?: string }) {
  const reduced = useReducedMotion() === true;
  const { t } = useStoryClock({ ms: story.ms, playing: !reduced, loop: true, rest: AGAIN_HOLD_MS + AGAIN_FADE_MS });
  return <StoryFrame className={className} story={story} t={reduced ? story.poster : t} />;
}

// ---- A page, flat, under a moving camera ------------------------------------------------

/** Where the cursor comes in from, on the stage, before it rides to its first stop. */
export const CURSOR_FROM = [-10, 150] as const;

/** A camera that only moves across the page and in and out: straight on, never turned. */
export function flat(focusX: number, focusY: number, scale: number): Camera {
  return { focusX, focusY, scale, turnX: 0, turnY: 0, tilt: 0 };
}

/** A page rising straight up into the frame, untipped. */
export function riseFlat(t: number): Rise {
  return { lift: riseAt(t).lift, tip: 0 };
}

/** A camera through keyframes: at each time in `at`, the camera in `values`. */
export function cameraThrough(t: number, at: readonly number[], values: readonly Camera[]): Camera {
  const field = (key: keyof Camera) => keyframes(t, at, values.map((camera) => camera[key]), easeInOutCubic);
  return { focusX: field("focusX"), focusY: field("focusY"), scale: field("scale"), turnX: field("turnX"), turnY: field("turnY"), tilt: field("tilt") };
}

/** A place the cursor goes on a page, from `at` over `ms`. */
export interface Stop {
  at: number;
  ms: number;
  x: number;
  y: number;
}

/**
 * Where the cursor is at `t`: in from the lower left, then to each stop in
 * turn, aiming through the camera at the point on the page, so it rides with
 * the page as the camera moves.
 */
export function cursorAlong(t: number, stops: readonly Stop[], camera: Camera): readonly [x: number, y: number] {
  const rise = riseFlat(t);
  return stops.reduce<readonly [number, number]>(([x, y], stop) => {
    const moved = along(t, stop.at, stop.ms, easeInOutCubic);
    if (moved <= 0) return [x, y];
    const [toX, toY] = project(camera, stop.x, stop.y, 0, rise);
    return [mix(x, toX, moved), mix(y, toY, moved)];
  }, CURSOR_FROM);
}

/** The scene's page, flat, under its camera, rising straight up into the frame. */
export function PageShot({ t, camera, width, height, children }: { t: number; camera: Camera; width: number; height: number; children: ReactNode }) {
  return (
    <div className="absolute left-0 top-0" style={{ width, height, transformOrigin: "0 0", transform: cameraTransform(camera, riseFlat(t)) }}>
      <div className="absolute inset-0" style={{ ...PAGE_SHELL, backgroundColor: CONSOLE.page }} />
      {children}
    </div>
  );
}

/** A blinking caret, on for the first 530 ms of each second from `from`. */
export function Caret({ t, from, height = 15 }: { t: number; from: number; height?: number }) {
  if (t < from || (t - from) % 1_000 >= 530) return null;
  return <span style={{ display: "inline-block", width: 1, height, marginLeft: 1, verticalAlign: "-3px", backgroundColor: CONSOLE.text }} />;
}
