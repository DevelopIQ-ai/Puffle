"use client";

import { PuffleMark } from "@/components/puffle-mark";
import type { CSSProperties } from "react";
import {
  CheckIcon,
  ClockIcon,
  FileTextIcon,
  MailIcon,
  SendIcon,
  TrashIcon,
  type IconComponent
} from "@/components/ui/icons";

import {
  ACCENT,
  ACCENT_LIGHT,
  BOUNCE,
  CENTRE_X,
  CENTRE_Y,
  INK,
  LedPanel,
  NIGHT_PANEL,
  POP,
  ROLL,
  ROLL_LANDS,
  STORY_HEIGHT,
  STORY_WIDTH,
  StoryCursor,
  StoryMotion,
  TILE,
  TILE_BORDER,
  TILE_SHADOW,
  along,
  centredAt,
  clamp01,
  defineStory,
  keyframes,
  linear,
  mix,
  outCubic,
  outExpo,
  poppingLine,
  wobble,
  type SceneProps
} from "./story-kit";

/**
 * ============================================================================
 * EXPERIMENT: the welcome card's story, ten seconds, on a loop.
 * ============================================================================
 * Rings ripple out, the problem is named (busywork), its cards are thrown
 * away, Puffle handles it all, the work gets done, and it ends on Puffle's
 * logo and name. That holds for a second, fades, and the story starts again.
 *
 * Drawn with the story kit (`story-kit.tsx`); this file only writes the
 * scenes.
 *
 * It replaces the welcome card's original graphic (`PuffleMotion` in
 * `motion.tsx`, still there and untouched) only through the welcome step's
 * `animation: "welcome-story"` in `lib/product-tour-steps.ts`. To go back,
 * set that to `"welcome"`. To remove the experiment, also delete this file,
 * its entries in `motion.tsx`, and `"welcome-story"` from `ProductTourAnimation`.
 * ============================================================================
 */

/** The welcome card's story, scene by scene, and how long each plays, in ms. */
export const WELCOME_STORY = defineStory(
  [
    { id: "ripple", label: "Intro", ms: 900, View: RippleScene },
    { id: "words", label: "The problem", ms: 1_900, View: WordsScene },
    { id: "problem", label: "The pile-up", ms: 2_300, View: ProblemScene },
    { id: "turn", label: "The turn", ms: 1_500, View: TurnScene },
    { id: "solution", label: "The work done", ms: 2_300, View: SolutionScene },
    { id: "brand", label: "Puffle", ms: 1_100, View: BrandScene }
  ],
  { lightRisesWith: "solution" }
);

/** The welcome card's story, played on a loop. */
export function WelcomeStoryMotion({ className }: { className?: string }) {
  return <StoryMotion className={className} story={WELCOME_STORY} />;
}

// ---- Scene 1: rings ripple out from a point of light ----------------------------

function RippleScene({ t }: { t: number }) {
  return (
    <>
      {[0, 160, 320].map((delay) => {
        const progress = along(t, delay, 1_100, outExpo);
        return (
          <span
            className="rounded-full"
            key={delay}
            style={{
              ...centredAt(CENTRE_X, CENTRE_Y, 40, 40),
              border: `2px solid ${ACCENT}`,
              transform: `scale(${mix(0.2, 7, progress)})`,
              opacity: t < delay ? 0 : mix(0.9, 0, progress)
            }}
          />
        );
      })}
      <span
        className="rounded-full"
        style={{
          ...centredAt(CENTRE_X, CENTRE_Y, 12, 12),
          backgroundColor: ACCENT,
          boxShadow: "0 0 22px 6px rgba(47, 91, 234, 0.55)",
          transform: `scale(${keyframes(t, [0, 250, 500], [0, 1.5, 1], outExpo)})`
        }}
      />
    </>
  );
}

// ---- Scene 2: the problem, a few words at a time --------------------------------

const WORDS = ["Every team", "is buried in", "busywork."] as const;
const WORD_MS = 560;

function WordsScene({ t }: { t: number }) {
  return (
    <>
      {WORDS.map((word, index) => {
        const appear = index * WORD_MS;
        const last = index === WORDS.length - 1;
        const next = last ? null : appear + WORD_MS;
        if (t < appear || (next !== null && t > next + 180)) return null;
        return (
          <p
            className="absolute inset-0 flex items-center justify-center whitespace-nowrap font-semibold"
            key={word}
            style={{ fontSize: 22, letterSpacing: "-0.02em", color: last ? ACCENT : INK, ...poppingLine(t, appear, next) }}
          >
            {word}
          </p>
        );
      })}
    </>
  );
}

// ---- Scene 3: the chores drop in and are thrown in the bin -----------------------

const CHORES: readonly { label: string; Icon: IconComponent }[] = [
  { label: "Inbox piling up", Icon: MailIcon },
  { label: "Reports by hand", Icon: FileTextIcon },
  { label: "Missed follow-ups", Icon: ClockIcon }
];
const CARD_Y = 46;
const BIN_Y = 104;

// One chore's life, in ms from when it appears. The next one appears while the
// last is still falling, so something is always moving.
const CHORE_EVERY = 620;
const CHORE_SETTLED = 380;
const CHORE_TOSSED = 520;
const CHORE_FALL_MS = 440;
const CHORE_LANDS = CHORE_TOSSED + CHORE_FALL_MS;

function ProblemScene({ t }: { t: number }) {
  // The bin rings each time a chore lands in it.
  const knock = CHORES.reduce((sum, _, index) => sum + wobble(t - index * CHORE_EVERY - CHORE_LANDS), 0);
  return (
    <>
      {CHORES.map((chore, index) => {
        const local = t - index * CHORE_EVERY;
        if (local < 0 || local > CHORE_LANDS) return null;
        const side = index % 2 === 0 ? 1 : -1;
        const enter = along(local, 0, CHORE_SETTLED, outCubic);
        const fall = along(local, CHORE_TOSSED, CHORE_FALL_MS);
        // It falls from rest and gathers speed, as things do.
        const y = fall > 0 ? mix(CARD_Y, BIN_Y, fall * fall) : mix(CARD_Y - 26, CARD_Y, enter);
        return (
          <div
            className="flex items-center gap-1.5 whitespace-nowrap rounded-full font-medium"
            key={chore.label}
            style={{
              border: `1px solid ${TILE_BORDER}`,
              backgroundColor: TILE,
              color: INK,
              position: "absolute",
              left: CENTRE_X,
              top: 0,
              height: 32,
              padding: "0 12px",
              fontSize: 12,
              boxShadow: TILE_SHADOW,
              opacity: Math.min(along(local, 0, 160), 1 - along(local, CHORE_LANDS - 110, 110)),
              transform: `translate(-50%, ${y - 16}px) scale(${mix(0.94, 1, enter) * mix(1, 0.25, fall * fall)}) rotate(${(mix(-4, 0, enter) + 12 * fall) * side}deg)`
            }}
          >
            <chore.Icon style={{ width: 14, height: 14, color: ACCENT }} />
            {chore.label}
          </div>
        );
      })}
      {/* Drawn over the chores, so each one drops in behind it. */}
      <div
        className="flex items-center justify-center rounded-full"
        style={{
          ...centredAt(CENTRE_X, BIN_Y, 34, 34),
          border: `1px solid ${TILE_BORDER}`,
          backgroundColor: TILE,
          color: INK,
          boxShadow: TILE_SHADOW,
          transform: `scale(${mix(0.6, 1, along(t, 0, 300, POP)) * (1 + 0.2 * knock)}) rotate(${-8 * knock}deg)`
        }}
      >
        <TrashIcon style={{ width: 16, height: 16 }} />
      </div>
    </>
  );
}

// ---- Scene 4: the turn. The stage flips, and Puffle is picked out ------------------

function TurnScene({ t, pitch }: SceneProps) {
  const reveal = along(t, 0, 500, outExpo);
  const line = along(t, 180, 450, POP);
  const select = along(t, 750, 300, outExpo);
  const cursor = along(t, 350, 500, outExpo);
  return (
    <div
      className="absolute inset-0 flex items-center justify-center"
      style={{ clipPath: `circle(${mix(0, 150, reveal)}% at 50% 50%)` }}
    >
      <LedPanel panel={NIGHT_PANEL} pitch={pitch} />
      <p
        className="relative whitespace-nowrap font-semibold"
        style={{ color: "#ffffff", fontSize: 19, letterSpacing: "-0.02em", opacity: along(t, 180, 200), transform: `translateY(${mix(8, 0, line)}px)` }}
      >
        <span className="relative inline-block" style={{ padding: "0 2px" }}>
          <span
            className="absolute rounded-[4px]"
            style={{
              inset: "-2px 0",
              border: `1px dashed ${ACCENT_LIGHT}`,
              background: "rgba(122, 162, 255, 0.30)",
              opacity: select,
              transform: `scaleX(${select})`,
              transformOrigin: "left"
            }}
          />
          <span className="relative">Puffle</span>
          {/* Pinned to the word, so it points at Puffle whatever the line says. */}
          <StoryCursor
            colour={ACCENT_LIGHT}
            labelColour="#06112e"
            style={{
              left: "calc(100% - 16px)",
              top: "calc(100% - 4px)",
              opacity: along(t, 350, 150),
              transform: `translate(${mix(70, 0, cursor)}px, ${mix(40, 0, cursor)}px)`
            }}
          />
        </span>{" "}
        handles it all.
      </p>
    </div>
  );
}

// ---- Scene 5: the work done. A glowing orb on its orbits ---------------------------

const DONE: readonly { label: string; Icon: IconComponent }[] = [
  { label: "Inbox answered", Icon: MailIcon },
  { label: "Reports sent", Icon: SendIcon },
  { label: "Follow-ups done", Icon: CheckIcon }
];
const DONE_MS = 760;
const ORB_X = 30;
const ORB_Y = CENTRE_Y;
const ORB = 74;

function SolutionScene({ t }: { t: number }) {
  const step = Math.min(DONE.length - 1, Math.floor(t / DONE_MS));
  const orb = along(t, 0, 450, POP);
  const pulse = along(t, step * DONE_MS, 700, outExpo);
  return (
    <>
      <svg className="absolute inset-0 overflow-visible" height={STORY_HEIGHT} width={STORY_WIDTH}>
        {[70, 118, 168].map((radius, ring) => (
          <g key={radius} transform={`rotate(${(t / (7_000 + ring * 3_000)) * 360 + ring * 40} ${ORB_X} ${ORB_Y})`}>
            <circle cx={ORB_X} cy={ORB_Y} fill="none" r={radius} stroke={INK} strokeOpacity={0.14} />
            <circle cx={ORB_X + radius} cy={ORB_Y} fill={INK} r={ring === 1 ? 4 : 3} />
            <circle cx={ORB_X} cy={ORB_Y - radius} fill={ACCENT} r={2.5} />
          </g>
        ))}
      </svg>
      <div
        className="rounded-full text-white"
        style={{
          ...centredAt(ORB_X, ORB_Y, ORB, ORB),
          backgroundImage: `radial-gradient(circle at 35% 30%, #6f95ff, ${ACCENT} 70%)`,
          boxShadow: "0 0 34px 6px rgba(47, 91, 234, 0.45)",
          opacity: along(t, 0, 200),
          transform: `scale(${mix(0.6, 1, orb)})`
        }}
      >
        <span
          className="absolute inset-0 rounded-full"
          style={{ border: "2px solid rgba(255,255,255,0.6)", opacity: mix(0.5, 0, pulse), transform: `scale(${mix(1, 1.5, pulse)})` }}
        />
        {DONE.map(({ label, Icon }, index) => {
          const appear = index * DONE_MS;
          const last = index === DONE.length - 1;
          const leave = last ? 0 : along(t, appear + DONE_MS, 150);
          if (t < appear || leave >= 1) return null;
          const pop = along(t, appear, 400, POP);
          return (
            <span
              className="absolute inset-0 flex items-center justify-center"
              key={label}
              style={{
                opacity: Math.min(along(t, appear, 150), 1 - leave),
                transform: `scale(${mix(0.4, 1, pop) - 0.6 * leave}) rotate(${mix(-40, 0, pop) + 40 * leave}deg)`
              }}
            >
              <Icon style={{ width: 20, height: 20 }} />
            </span>
          );
        })}
      </div>
      <div className="absolute" style={{ left: 100, top: ORB_Y - 17 }}>
        <span
          className="block font-semibold uppercase"
          style={{ color: ACCENT, fontSize: 9, letterSpacing: "0.12em", opacity: along(t, 100, 250) }}
        >
          Done by Puffle
        </span>
        <RollingLabel t={t} />
      </div>
    </>
  );
}

/** As tall as the type, so the block is solid and its faces meet at the edge. */
const LABEL_HEIGHT = 19;
const ROLL_MS = 520;
/** How high the block rises as it tips over its edge, and how hard it lands, in px. Barely, both. */
const ROLL_LIFT = 2;
const ROLL_THUD = 1.4;
/** How far the label showing tips before it is gone, in degrees, so its type is never seen slanting away. */
const ROLL_GONE_AT = 28;

/**
 * The labels as the faces of a block that rolls up on the spot: the one
 * showing tips back and is gone as the next comes up from underneath. The
 * block turns a quarter each time a new piece of work is done, the first
 * from a blank face. Like a block rolled over its edge on the ground, it
 * rises a little as it tips and lands with a small thud.
 */
function RollingLabel({ t }: { t: number }) {
  const starts = DONE.map((_, index) => index * DONE_MS + 60);
  const turns = starts.reduce((sum, start) => sum + along(t, start, ROLL_MS, ROLL), 0);
  const bob = starts.reduce((sum, start) => {
    const local = t - start;
    const landed = ROLL_LANDS * ROLL_MS;
    return sum - ROLL_LIFT * Math.sin(Math.PI * clamp01(local / landed)) + ROLL_THUD * wobble(local - landed);
  }, 0);
  const depth = LABEL_HEIGHT / 2;
  // With room above, for the block's corners as it turns.
  return (
    <span className="relative block" style={{ height: LABEL_HEIGHT, marginTop: 3, transform: `translateY(${bob}px)` }}>
      {DONE.map(({ label }, index) => {
        // The label's face, from facing down (-90) through facing us (0) to facing up (90).
        const face = (turns - index - 1) * 90;
        if (Math.abs(face) >= 90) return null;
        const leaving = index + 1 < starts.length && t >= starts[index + 1]!;
        return (
          <span
            className="absolute left-0 top-0 whitespace-nowrap font-semibold"
            key={label}
            style={{
              color: INK,
              fontSize: 17,
              lineHeight: `${LABEL_HEIGHT}px`,
              letterSpacing: "-0.02em",
              backfaceVisibility: "hidden",
              // The one leaving is gone early; the one coming up catches the light as it turns to face us.
              opacity: leaving ? clamp01(1 - face / ROLL_GONE_AT) ** 2 : clamp01((Math.cos((face * Math.PI) / 180) - 0.3) / 0.7),
              // Seen from in front of the label itself, whatever its width.
              transform: `perspective(320px) translateZ(${-depth}px) rotateX(${face}deg) translateZ(${depth}px)`
            }}
          >
            {label}
          </span>
        );
      })}
    </span>
  );
}

// ---- Scene 6: Puffle's logo spins in with a burst, and its name follows ------------

const SPARKLES = [0, 45, 90, 135, 180, 225, 270, 315] as const;
const SPARKLE_COLOURS = ["#4169e1", "#9aafed", "#6684df", "#ffffff"] as const;
const NAME = "Puffle";
const LOGO = 44;

function BrandScene({ t }: { t: number }) {
  const spin = along(t, 0, 700, BOUNCE);
  const ring = along(t, 300, 800, outExpo);
  const burst = along(t, 320, 700, outExpo);
  return (
    <div className="absolute inset-0 flex items-center justify-center" style={{ gap: 10 }}>
      <div className="relative" style={{ width: LOGO, height: LOGO }}>
        {SPARKLES.map((angle, index) => (
          <span
            className="absolute rounded-full"
            key={angle}
            style={{
              ...centredAt(LOGO / 2, LOGO / 2, 6, 6),
              backgroundColor: SPARKLE_COLOURS[index % SPARKLE_COLOURS.length],
              opacity: t < 320 ? 0 : keyframes(burst, [0, 0.4, 1], [0, 1, 0], linear),
              transform: `translate(${Math.cos((angle * Math.PI) / 180) * 34 * burst}px, ${Math.sin((angle * Math.PI) / 180) * 34 * burst}px) scale(${keyframes(burst, [0, 0.4, 1], [0.4, 1, 0.3], linear)})`
            }}
          />
        ))}
        <span
          className="absolute inset-0 rounded-full"
          style={{ border: `2px solid ${ACCENT}`, opacity: t < 300 ? 0 : mix(0.6, 0, ring), transform: `scale(${mix(0.6, 2, ring)})` }}
        />
        <PuffleMark
          className="relative size-full object-contain"
          style={{
            opacity: along(t, 0, 200),
            transform: `scale(${spin}) rotate(${mix(-140, 0, along(t, 0, 700, outExpo))}deg)`
          }}
        />
      </div>
      <p className="flex font-semibold" style={{ color: INK, fontSize: 26, letterSpacing: "-0.03em" }}>
        {NAME.split("").map((letter, index) => {
          const appear = 380 + index * 60;
          const pop = along(t, appear, 450, POP);
          return (
            <span
              key={index}
              style={{
                opacity: along(t, appear, 200),
                transform: `translateX(${mix(10, 0, pop)}px)`,
                filter: `blur(${mix(6, 0, along(t, appear, 250))}px)`
              }}
            >
              {letter}
            </span>
          );
        })}
      </p>
    </div>
  );
}
