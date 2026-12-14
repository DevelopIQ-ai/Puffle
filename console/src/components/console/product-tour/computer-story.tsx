"use client";

import type { ComponentType, CSSProperties } from "react";
import {
  AlignLeftIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  BoldIcon,
  ChartColumnIcon,
  EllipsisVerticalIcon,
  FolderIcon,
  ItalicIcon,
  LockIcon,
  MinusIcon,
  PlusIcon,
  ReloadIcon,
  SearchIcon,
  SigmaIcon,
  StopIcon,
  TrashIcon,
  UndoIcon,
  XIcon
} from "@/components/ui/icons";

import {
  CENTRE_X,
  CENTRE_Y,
  LedPanel,
  Lit,
  NIGHT_PANEL,
  STORY_HEIGHT,
  STORY_WIDTH,
  StoryMotion,
  along,
  clickAt,
  defineStory,
  easeInOut,
  easeInOutCubic,
  mix,
  outCubic,
  typed,
  type Panel,
  type SceneProps
} from "./story-kit";

/**
 * ============================================================================
 * EXPERIMENT: the computer tip's story, on a loop.
 * ============================================================================
 * After the reference film: a title over Puffle's own computer as it rises
 * into view close up, then the camera pulls back as the title lifts away, and
 * the computer does one everyday job, comparing a competitor's pricing, in
 * three steps, each named beside it as it happens: it browses to Acme's
 * pricing page, opens the spreadsheet on its desktop, and uses the
 * spreadsheet app, typing Acme in and putting a chart on the sheet from its
 * Insert menu. Then two big words either side of the PC, and the shot closes
 * into a glowing card that switches off like a screen, to a line and then to
 * nothing, leaving the panel the story starts from.
 *
 * The screen is the computer's own, as the Computer pane streams it: Chrome
 * and a spreadsheet on an Xfce desktop, tidied a little. Its text is sized
 * and coloured like that desktop; the story's own words are set like the
 * other stories'. Everything is on the deep blue panel, with pools of light
 * drifting across it.
 *
 * Drawn with the story kit (`story-kit.tsx`); this file only writes the
 * scenes. One picture, `Film`, runs through every scene on the story's own
 * time, so they hand over without a seam.
 *
 * It replaces the computer tip's graphic (`ComputerMotion` in `motion.tsx`,
 * still there and untouched) only through that tip's
 * `animation: "computer-story"` in `lib/product-tour-steps.ts`. To go back,
 * set that to `"computer"`. To remove the experiment, also delete this file,
 * its entries in `motion.tsx`, and `"computer-story"` from `ProductTourAnimation`.
 * ============================================================================
 */

/** What happens when, in ms into the story. */
const DO = {
  /** The camera pulls back from the screen as the title lifts away. */
  pullBack: 1_300,
  // Browse: a search, its results, and Acme's pricing page.
  browse: 2_300,
  type: 2_350,
  enter: 2_900,
  toResult: 3_050,
  clickResult: 3_400,
  pricing: 3_520,
  // Open files: the spreadsheet on the desktop, opened.
  files: 4_500,
  toFile: 4_500,
  doubleClick: [4_900, 5_010],
  sheetOpens: 5_050,
  // Use apps: Acme's row typed in, then a chart put on the sheet from the Insert menu.
  apps: 6_300,
  toCell: 6_300,
  clickCell: 6_650,
  toInsert: 7_500,
  clickInsert: 7_800,
  toChart: 7_900,
  clickChart: 8_150,
  chart: 8_200,
  // The words, the card, and the screen switching off.
  words: 9_000,
  card: 10_450,
  squash: 12_100,
  collapse: 12_700
} as const;
const END = 13_500;
/** How long the shot takes to close into the card, the card to squash to a line, and the line to shrink to nothing. */
const CLOSE_MS = 1_300;
const SQUASH_MS = 600;
const COLLAPSE_MS = 450;

/** The scenes, each a stretch of the one film. */
const BEATS = [
  { id: "intro", label: "The title", at: 0 },
  { id: "browse", label: "Browse", at: DO.browse },
  { id: "files", label: "Open files", at: DO.files },
  { id: "apps", label: "Use apps", at: DO.apps },
  { id: "words", label: "Private computer", at: DO.words },
  { id: "card", label: "Into a card", at: DO.card }
] as const;

/** The film from `start` on, as a scene draws it. */
function filmFrom(start: number): ComponentType<SceneProps> {
  return function FilmScene({ t, pitch }: SceneProps) {
    return <Film g={start + t} pitch={pitch} />;
  };
}

/** The computer tip's story, scene by scene, and how long each plays, in ms. */
export const COMPUTER_STORY = defineStory(
  BEATS.map((beat, index) => {
    const next = BEATS[index + 1];
    return {
      id: beat.id,
      label: beat.label,
      ms: (next?.at ?? END) - beat.at,
      View: filmFrom(beat.at),
      // One picture throughout, so every handover is seamless.
      ...(index > 0 ? { fadeIn: 0 } : {}),
      ...(next ? { fadeOut: 0 } : {})
    };
  }),
  // Still, it shows the PC between its two words: the screen it ends on says nothing alone.
  { lightRisesWith: "card", panel: NIGHT_PANEL, poster: 9_800 }
);

/** The computer tip's story, played on a loop. */
export function ComputerStoryMotion({ className }: { className?: string }) {
  return <StoryMotion className={className} story={COMPUTER_STORY} />;
}

// ---- Motion helpers ---------------------------------------------------------------

/** A wipe from the left, `w` from 0 to 130: a soft edge sweeping across, then clear. */
function wipe(w: number): CSSProperties {
  if (w >= 130) return {};
  const mask = `linear-gradient(90deg, #000 ${w - 30}%, transparent ${w}%)`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/** A blur, or none at all once it reaches 0, so nothing stays blurred for nothing. */
function blur(px: number): CSSProperties {
  return px > 0.01 ? { filter: `blur(${px}px)` } : {};
}

// ---- The camera ---------------------------------------------------------------------

/**
 * How the shot moves: the PC rising into view close up under the title, the
 * camera pulling back from it in one curve as the title lifts away, then a
 * second pull-back as the big words come, a slow creep, and the close into
 * the card, which then switches off like a screen.
 */
function shotAt(g: number) {
  const rise = along(g, 0, 900, outCubic);
  const pull = along(g, DO.pullBack, 1_000, easeInOutCubic);
  const second = along(g, DO.words - 100, 1_100, easeInOut);
  const creep = along(g, DO.words + 1_000, 1_400);
  return {
    pull,
    /** The PC rising from below, tipped back, coming up to face the camera. */
    lift: 70 * (1 - rise),
    tip: 16 * (1 - rise),
    /** The camera on the PC: its scale, and how far down it holds the PC so the title fits over it. */
    s: mix(1.55, 1.08, pull) - 0.24 * second - 0.02 * creep,
    dy: mix(30, 0, pull),
    /**
     * The far wall moving a tenth as much as the camera. It starts square with
     * the kit's own panel, which a loop starts from, and settles back as the
     * camera pulls back.
     */
    parallax: 1 + 0.025 * along(g, 0, 600, outCubic) * (1 - pull),
    /** How far the shot has closed into the card, and how small that leaves what is in it. */
    close: along(g, DO.card, CLOSE_MS, easeInOutCubic),
    inCard: 1 - 0.18 * along(g, DO.card, CLOSE_MS, easeInOutCubic),
    /** The card squashing to a line, as a screen switching off does, and the line shrinking to nothing. */
    squash: along(g, DO.squash, SQUASH_MS, easeInOutCubic),
    collapse: along(g, DO.collapse, COLLAPSE_MS, easeInOutCubic)
  };
}

type Shot = ReturnType<typeof shotAt>;

// ---- The film ---------------------------------------------------------------------------

/**
 * The whole film at `g` ms in: the night world with the shot in it, and from
 * `DO.card` on, that world closing into a card on its glowing plate, then
 * switching off: down to a line of light, the plate going with it, and the
 * line shrinking to nothing, until only the panel is left. Around the card
 * the kit's own panel shows, with its light rising, a little darker until the
 * screen is off.
 */
function Film({ g, pitch }: { g: number; pitch: number }) {
  const shot = shotAt(g);
  const world = <World g={g} pitch={pitch} shot={shot} />;
  if (g < DO.card) return world;
  const { close, squash, collapse } = shot;
  const inset = {
    x: 36 * close + 4 * squash + (CENTRE_X - 40) * collapse,
    y: 17 * close + (CENTRE_Y - 1 - 17) * squash,
    radius: 7 + 3 * close + 3 * squash
  };
  const shown = along(g, DO.card, 400);
  return (
    <>
      <NightWall base={false} g={g} pitch={pitch} shot={shot} />
      <div className="absolute inset-0" style={{ backgroundColor: `rgba(1, 8, 32, ${0.35 * close * (1 - collapse)})` }} />
      {collapse < 1 && (
        <>
          {/* The frosted plate behind the card, its edge catching the light, gone as the screen switches off. */}
          <div
            className="absolute"
            style={{
              inset: `${-8 + 17 * close + 3 * squash}px ${-10 + 36 * close + 5 * squash}px`,
              borderRadius: 14,
              border: "1px solid rgba(255, 255, 255, 0.8)",
              backgroundImage: "linear-gradient(100deg, rgba(130, 195, 255, 0.62), rgba(185, 210, 255, 0.5) 50%, rgba(150, 160, 255, 0.6))",
              backdropFilter: "blur(6px)",
              WebkitBackdropFilter: "blur(6px)",
              boxShadow: "0 0 22px 3px rgba(122, 162, 255, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.8)",
              opacity: shown * (1 - squash)
            }}
          />
          <div
            className="absolute"
            style={{ inset: `${inset.y}px ${inset.x}px`, borderRadius: inset.radius, boxShadow: "0 12px 26px -10px rgba(13, 27, 62, 0.55)", opacity: shown * (1 - squash) }}
          />
          {/* The card: the world clipped to it, closing faster than what is in it, then squashed to a line. */}
          <div
            className="absolute inset-0"
            style={{ backgroundColor: "#071a4f", clipPath: `inset(${inset.y}px ${inset.x}px round ${inset.radius}px)` }}
          >
            <div
              className="absolute inset-0"
              style={{ transformOrigin: `${CENTRE_X}px ${CENTRE_Y}px`, transform: `scale(${shot.inCard}, ${shot.inCard * (1 - 0.99 * squash)})` }}
            >
              {world}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/**
 * The night world: the wall, the title while it is up, and the PC. As the
 * card squashes, the wall in it gives way to the card's own fill, leaving the
 * screen's line of light.
 */
function World({ g, pitch, shot }: { g: number; pitch: number; shot: Shot }) {
  const kept = 1 - along(g, DO.squash, 450, easeInOutCubic);
  return (
    <div className="absolute inset-0 overflow-hidden">
      <div className="absolute inset-0" style={{ opacity: kept }}>
        <NightWall g={g} pitch={pitch} shot={shot} />
      </div>
      <PcShot g={g} kept={kept} shot={shot} />
      <Title g={g} shot={shot} />
    </div>
  );
}

// ---- The wall: the deep blue panel, with light drifting across it ----------------------

/** The night panel's squares, lit: the same surface, so only the squares brighten where a pool passes. */
const LIT_PANEL: Panel = {
  surface: NIGHT_PANEL.surface,
  cells: [[0, "#1b3f86"], [0.2, "#1b3d8a"], [0.4, "#20469e"], [0.6, "#2855bf"], [0.8, "#3468e0"], [1, "#4f82ff"]]
};

/**
 * The deep blue panel, with two soft pools of light drifting across it at a
 * steady pace, one along the lower rows and one the other way along the top,
 * lighting the squares they pass. The wall moves a tenth as much as the
 * camera does, for a little depth. Without its `base`, only the pools are
 * drawn, over the kit's own panel. They come up out of that panel as a loop
 * starts over.
 */
function NightWall({ g, pitch, shot, base = true }: { g: number; pitch: number; shot: Shot; base?: boolean }) {
  const through = g / END;
  const lit = 0.9 * along(g, 0, 300);
  return (
    <div className="absolute inset-0" style={{ transformOrigin: `${CENTRE_X}px ${CENTRE_Y}px`, transform: `scale(${shot.parallax})` }}>
      {base && <LedPanel panel={NIGHT_PANEL} pitch={pitch} />}
      <Pool height={130} lit={lit} pitch={pitch} width={200} x={30 + 190 * through} y={96} />
      <Pool height={90} lit={lit} pitch={pitch} width={150} x={214 - 120 * through} y={30} />
    </div>
  );
}

/**
 * One pool of light: the lit panel seen through a soft ellipse centred on
 * (`x`, `y`). It moves by transform, and its panel the opposite way, so its
 * squares stay in register with the wall's without repainting.
 */
function Pool({ x, y, width, height, lit, pitch }: { x: number; y: number; width: number; height: number; lit: number; pitch: number }) {
  const left = x - width / 2;
  const top = y - height / 2;
  const mask = "radial-gradient(closest-side, #000 0%, rgba(0, 0, 0, 0.5) 50%, transparent 100%)";
  return (
    <div
      className="absolute left-0 top-0"
      style={{ width, height, opacity: lit, maskImage: mask, WebkitMaskImage: mask, transform: `translate(${left}px, ${top}px)`, willChange: "transform" }}
    >
      <div className="absolute left-0 top-0" style={{ width: STORY_WIDTH, height: STORY_HEIGHT, transform: `translate(${-left}px, ${-top}px)` }}>
        <LedPanel panel={LIT_PANEL} pitch={pitch} />
      </div>
    </div>
  );
}

// ---- The title ---------------------------------------------------------------------------

/** The title over the PC as it rises, wiping in from the left, then lifting away as the camera pulls back. */
function Title({ g, shot }: { g: number; shot: Shot }) {
  if (shot.pull >= 1) return null;
  return (
    <p
      className="absolute inset-x-0 whitespace-nowrap text-center font-semibold"
      style={{
        top: 4,
        color: "#ffffff",
        fontSize: 13,
        lineHeight: "16px",
        letterSpacing: "-0.02em",
        opacity: along(g, 80, 250) * (1 - shot.pull),
        transform: `translateY(${-14 * shot.pull}px)`
      }}
    >
      <span className="inline-block" style={{ ...blur(6 * (1 - along(g, 80, 450, outCubic)) + 3 * shot.pull), ...wipe(130 * along(g, 80, 500, outCubic)) }}>
        A <Lit>desktop</Lit> in the cloud
      </span>
    </p>
  );
}

// ---- The PC -------------------------------------------------------------------------------

/** The desktop is drawn at this size, then scaled to fit the screen. */
const VM_W = 320;
const VM_H = 200;

/** The PC in the world, at camera scale 1: its body, screen, neck and foot. */
const BODY = { left: 67, top: 18, width: 128, height: 82 };
const SCREEN = { left: 70, top: 21, width: 122, height: 76 };
const SCREEN_SCALE = SCREEN.width / VM_W;
/** The height the camera centres on: the middle of the screen. */
const PC_Y = SCREEN.top + SCREEN.height / 2;

/** Where a point of the PC's world lands on the stage, through the camera. */
function toStage(shot: Shot, x: number, y: number): readonly [x: number, y: number] {
  return [CENTRE_X + (x - CENTRE_X) * shot.s, PC_Y + (y - PC_Y) * shot.s + shot.dy];
}

/**
 * The PC, front on: a thin even bezel, a slim stand and a glowing screen. It
 * rises in close, tipped back, and the camera pulls back from it twice.
 * Around it, what the computer does arrives as the screen does it, then gives
 * way to two big words either side.
 */
function PcShot({ g, shot, kept }: { g: number; shot: Shot; kept: number }) {
  return (
    <>
      <div className="absolute inset-0" style={{ perspective: 500, perspectiveOrigin: `${CENTRE_X}px ${STORY_HEIGHT}px` }}>
        <div
          className="absolute inset-0"
          style={{ transformOrigin: `${CENTRE_X}px ${STORY_HEIGHT}px`, transform: `translateY(${shot.lift}px) rotateX(${shot.tip}deg)`, opacity: along(g, 0, 150) }}
        >
          <div className="absolute inset-0" style={{ transformOrigin: `${CENTRE_X}px ${PC_Y}px`, transform: `translateY(${shot.dy}px) scale(${shot.s})` }}>
            {/* The screen's light on the wall behind. */}
            <div
              className="absolute rounded-full"
              style={{ left: CENTRE_X - 125, top: PC_Y - 85, width: 250, height: 170, backgroundImage: "radial-gradient(closest-side, rgba(122, 162, 255, 0.42), rgba(47, 91, 234, 0.18) 55%, transparent)" }}
            />
            <div className="absolute rounded-full" style={{ left: 96, top: 119, width: 70, height: 5, backgroundColor: "rgba(1, 8, 30, 0.5)", filter: "blur(2px)" }} />
            <div className="absolute" style={{ left: 116, top: 100, width: 30, height: 18, backgroundImage: "linear-gradient(to bottom, #0a1430, #1b3d6b)" }} />
            <div className="absolute" style={{ left: 111, top: 118, width: 40, height: 3, borderRadius: 1.5, backgroundColor: "#1b2c5c", boxShadow: "inset 0 1px 0 rgba(170, 200, 255, 0.3)" }} />
            <div
              className="absolute"
              style={{
                ...BODY,
                borderRadius: 4,
                backgroundImage: "linear-gradient(to bottom, #0d1430, #080d22)",
                border: "1px solid rgba(150, 180, 255, 0.18)",
                boxShadow: "0 0 16px 2px rgba(122, 162, 255, 0.3)"
              }}
            />
            <div className="absolute overflow-hidden" style={{ ...SCREEN, borderRadius: 1.5, boxShadow: "inset 0 0 0 0.5px rgba(0, 0, 0, 0.6)" }}>
              <Desktop g={g} scale={SCREEN_SCALE * shot.s * shot.inCard} />
            </div>
          </div>
        </div>
      </div>
      <Framing g={g} kept={kept} shot={shot} />
      <Labels g={g} shot={shot} />
      <BigWords g={g} />
    </>
  );
}

/**
 * What the computer does, each sliding in beside the PC from its own side as
 * the screen does it, and back out that way, clear of the screen: Browse to
 * its left, Open files over its top right, Use apps under its bottom right.
 * Each is pinned to a point on the PC's bezel, as fractions of it, plus a
 * nudge in px; `side` is the side it comes in from.
 */
const LABELS: readonly {
  text: string;
  at: number;
  leave: number;
  pin: { x: number; y: number; dx: number; dy: number };
  side: -1 | 1;
}[] = [
  { text: "Browse", at: DO.browse + 50, leave: DO.words, pin: { x: 0, y: 0.45, dx: -6, dy: 0 }, side: -1 },
  { text: "Open files", at: DO.files + 200, leave: DO.words + 30, pin: { x: 0.6, y: 0, dx: 0, dy: -8 }, side: 1 },
  { text: "Use apps", at: DO.apps + 50, leave: DO.words + 60, pin: { x: 0.66, y: 1, dx: 0, dy: 8 }, side: 1 }
];

function Labels({ g, shot }: { g: number; shot: Shot }) {
  const [left, top] = toStage(shot, BODY.left, BODY.top);
  const [right, bottom] = toStage(shot, BODY.left + BODY.width, BODY.top + BODY.height);
  return (
    <>
      {LABELS.map((label) => {
        const gone = along(g, label.leave, 320);
        if (g < label.at || gone >= 1) return null;
        const x = left + label.pin.x * (right - left) + label.pin.dx;
        const y = top + label.pin.y * (bottom - top) + label.pin.dy;
        const arrive = along(g, label.at, 500, outCubic);
        const dx = label.side * (24 * (1 - arrive) + 18 * along(g, label.leave, 320, easeInOutCubic));
        return (
          <span
            className="absolute flex items-center"
            key={label.text}
            style={{
              ...(label.side === -1 ? { right: STORY_WIDTH - x } : { left: x }),
              top: y,
              gap: 3,
              transform: `translate(${dx}px, -50%)`,
              opacity: along(g, label.at, 250) * (1 - gone),
              ...blur(4 * (1 - arrive) + 4 * gone)
            }}
          >
            <Sparkle at={label.at} g={g} />
            <span className="whitespace-nowrap font-medium" style={{ color: "#ffffff", fontSize: 10, lineHeight: "12px", textShadow: "0 1px 6px rgba(1, 10, 40, 0.65)" }}>
              {label.text}
            </span>
          </span>
        );
      })}
    </>
  );
}

/** The four-point sparkle that opens each label. */
function Sparkle({ g, at }: { g: number; at: number }) {
  return (
    <svg
      height={7}
      style={{ flexShrink: 0, opacity: along(g, at, 150), transform: `scale(${mix(0.6, 1, along(g, at, 300, outCubic))})`, filter: "drop-shadow(0 0 3px rgba(122, 162, 255, 0.8))" }}
      viewBox="0 0 7 7"
      width={7}
    >
      <path d="M3.5 0C3.9 2.3 4.7 3.1 7 3.5C4.7 3.9 3.9 4.7 3.5 7C3.1 4.7 2.3 3.9 0 3.5C2.3 3.1 3.1 2.3 3.5 0Z" fill="#ffffff" />
    </svg>
  );
}

/** A frame closing in around the PC as the big words come, the world outside it darkening; it becomes the card's ring. */
function Framing({ g, shot, kept }: { g: number; shot: Shot; kept: number }) {
  const alpha = (0.35 * along(g, DO.words + 150, 250, easeInOutCubic) + 0.27 * shot.close) * kept;
  if (alpha <= 0) return null;
  const f = along(g, DO.words + 150, 2_100, outCubic);
  return (
    <div
      className="pointer-events-none absolute"
      style={{ inset: `${2 + 15 * f}px ${4 + 25 * f}px`, borderRadius: 12, boxShadow: `0 0 0 200px rgba(1, 8, 32, ${alpha})` }}
    />
  );
}

/** Two big words either side of the PC, coming into focus as they move apart, and swept out as the card closes. */
function BigWords({ g }: { g: number }) {
  const appear = DO.words + 250;
  const leaving = along(g, DO.card + 100, 500);
  if (g < appear || leaving >= 1) return null;
  const x = 181 + 8 * along(g, appear, 450, outCubic) + 40 * along(g, DO.card, 800, easeInOutCubic);
  const style: CSSProperties = {
    top: PC_Y + 1,
    color: "#ffffff",
    fontSize: 14,
    lineHeight: "18px",
    letterSpacing: "-0.02em",
    textShadow: "0 2px 10px rgba(1, 10, 40, 0.5)",
    transform: "translateY(-50%)",
    opacity: along(g, appear, 250) * (1 - leaving),
    ...blur(6 * (1 - along(g, appear, 400, outCubic)) + 3 * leaving)
  };
  return (
    <>
      {/* Mirrored about the middle: its right edge as far in from the stage's right as the other's left edge is from its left. */}
      <span className="absolute whitespace-nowrap font-semibold" style={{ ...style, right: x }}>
        Private
      </span>
      <span className="absolute whitespace-nowrap font-semibold" style={{ ...style, left: x }}>
        computer
      </span>
    </>
  );
}

// ---- The computer's desktop: Chrome and a spreadsheet on Xfce -----------------------------

/** Chrome's, Xfce's and the spreadsheet's own colours. */
const UI = {
  text: "#202124",
  secondary: "#70757a",
  glyph: "#5f6368",
  tabText: "#3c4043",
  tabStrip: "#dee1e6",
  omnibox: "#f1f3f4",
  link: "#1a0dab",
  url: "#4d5156",
  accent: "#2f5bea",
  grid: "#e2e3e3",
  gridHead: "#f8f9fa",
  gridHeadActive: "#e8f0fe",
  selection: "#1a73e8",
  sheet: "#1e8e3e",
  menuHover: "#e8eaed",
  panel: "rgba(22, 24, 30, 0.96)"
} as const;

/** What Puffle searches for, what it finds, the plans on Acme's page, and the sheet it works in. */
const QUERY = "acme pricing";
const RESULTS: readonly { site: string; url: string; title: string; snippet: string; colour: string }[] = [
  { site: "Acme", url: "acme.com › pricing", title: "Pricing | Acme", snippet: "Plans for every team. Starter $19, Pro $49, Business $99.", colour: UI.accent },
  { site: "Reviews", url: "reviews.io › acme", title: "Acme reviews and pricing, 2026", snippet: "What teams pay for Acme, and what they get.", colour: "#f29900" },
  { site: "Acme", url: "acme.com › compare", title: "Acme vs Globex", snippet: "See how the plans compare, side by side.", colour: UI.accent }
];
const PLANS: readonly { name: string; price: string; popular?: boolean }[] = [
  { name: "Starter", price: "$19" },
  { name: "Pro", price: "$49", popular: true },
  { name: "Business", price: "$99" }
];
const SHEET_FILE = "competitors.xlsx";
/** The sheet's columns, their widths, and its rows: the headers and the two competitors already in it. */
const COLUMNS = ["A", "B", "C", "D", "E"] as const;
const SHEET_ROWS: readonly (readonly string[])[] = [
  ["Company", "Plan", "Price"],
  ["Northwind", "Team", "$39"],
  ["Globex", "Pro", "$59"]
];
/** Acme's row, which Puffle types in a cell at a time. */
const ACME_ROW: readonly { text: string; at: number; ms: number }[] = [
  { text: "Acme", at: 6_700, ms: 240 },
  { text: "Pro", at: 7_000, ms: 160 },
  { text: "$49", at: 7_250, ms: 160 }
];
/** The chart's bars: each company's price, the most a bar can be, and the one Puffle added. */
const BARS: readonly { name: string; price: number }[] = [
  { name: "Northwind", price: 39 },
  { name: "Globex", price: 59 },
  { name: "Acme", price: 49 }
];
const BAR_MAX = 60;
/** The spreadsheet's Insert menu, and the item that is chosen. */
const INSERT_ITEMS = ["Image", "Chart", "Table", "Function"] as const;
const CHOSEN = "Chart";

/** Where things sit on the desktop, in its own px: its icons down the left, Chrome's window, and the spreadsheet's window. */
const ICONS: readonly { name: string; kind: "folder" | "sheet" | "trash"; y: number }[] = [
  { name: "Home", kind: "folder", y: 34 },
  { name: SHEET_FILE, kind: "sheet", y: 82 },
  { name: "Trash", kind: "trash", y: 130 }
];
const ICON_X = 32;
const FILE = { x: ICON_X, y: 82 } as const;
const CHROME = { left: 70, top: 22, width: 242, height: 170 } as const;
const PAGE_TOP = 38;
const SHEET = { left: 66, top: 26, width: 246, height: 166 } as const;
/** The spreadsheet inside its window: the grid's top, its row header, rows and columns, and where Insert and its menu are. */
const GRID = { left: 6, top: 56, head: 12, rowHeader: 14, row: 14, columns: [58, 38, 34, 34, 34] } as const;
const INSERT = { x: 73, y: 22 } as const;
const INSERT_MENU = { left: 62, top: 28, width: 70, row: 12 } as const;
const CHART = { left: 160, top: 70, width: 80, height: 78 } as const;

/** The middle of the sheet's cell in `column` and `row` (row 1 is the headers), on the desktop. */
function cellAt(column: number, row: number): readonly [x: number, y: number] {
  const x = SHEET.left + GRID.left + GRID.rowHeader + GRID.columns.slice(0, column).reduce((sum, width) => sum + width, 0) + GRID.columns[column]! / 2;
  const y = SHEET.top + GRID.top + GRID.head + GRID.row * (row - 1) + GRID.row / 2;
  return [x, y];
}

/**
 * Where Puffle's pointer is on the desktop: resting under the search box, to
 * the first result, aside once it is clicked, over to the file, then to the
 * sheet's empty row and down out of it while it is typed, up to Insert, down
 * to Chart, and aside again so what it made is in sight.
 */
function pointerAt(g: number): readonly [x: number, y: number] {
  const [cellX, cellY] = cellAt(0, 4);
  const [belowX, belowY] = cellAt(1, 6);
  const stops: readonly { at: number; ms: number; to: readonly [number, number] }[] = [
    // The end of the first result's link, so the arrow falls on the line under it rather than the link.
    { at: DO.toResult, ms: 300, to: [CHROME.left + 82, CHROME.top + PAGE_TOP + 50] },
    // Beside the pricing page's heading, where there is nothing to cover.
    { at: DO.clickResult + 250, ms: 350, to: [CHROME.left + 196, CHROME.top + PAGE_TOP + 30] },
    { at: DO.toFile, ms: 350, to: [FILE.x, FILE.y] },
    { at: DO.toCell, ms: 300, to: [cellX, cellY] },
    // Down out of Acme's row while it is typed.
    { at: DO.clickCell + 120, ms: 300, to: [belowX, belowY] },
    { at: DO.toInsert, ms: 260, to: [SHEET.left + INSERT.x, SHEET.top + INSERT.y] },
    { at: DO.toChart, ms: 200, to: [SHEET.left + INSERT_MENU.left + 20, SHEET.top + INSERT_MENU.top + 4 + INSERT_MENU.row * 1.5] },
    { at: DO.chart + 100, ms: 350, to: [SHEET.left + 120, SHEET.top + 150] }
  ];
  return stops.reduce<readonly [number, number]>(
    ([x, y], stop) => {
      const moved = along(g, stop.at, stop.ms, easeInOutCubic);
      return [mix(x, stop.to[0], moved), mix(y, stop.to[1], moved)];
    },
    [CHROME.left + 166, CHROME.top + 128]
  );
}

/**
 * Puffle's desktop as the Computer pane shows it, drawn at 320 by 200 and
 * scaled onto the screen: Xfce's panel, the desktop's icons, Chrome, and the
 * spreadsheet, with Puffle's own pointer working them. `scale` is how big it
 * ends up on the stage, so the pointer never gets too small to see.
 */
function Desktop({ g, scale }: { g: number; scale: number }) {
  const [pointerX, pointerY] = pointerAt(g);
  const clicks = [DO.clickResult, ...DO.doubleClick, DO.clickCell, DO.clickInsert, DO.clickChart];
  const pressed = Math.max(0, ...clicks.map((at) => clickAt(g, at)));
  const pointer = Math.max(14, 6 / scale);
  return (
    <div
      className="absolute left-0 top-0 overflow-hidden"
      style={{ width: VM_W, height: VM_H, transformOrigin: "0 0", transform: `scale(${SCREEN_SCALE})`, backgroundImage: "linear-gradient(160deg, #1b3f94 0%, #2a5cc8 55%, #3b78e6 100%)" }}
    >
      <XfcePanel g={g} />
      {ICONS.map((icon) => (
        <DesktopIcon
          key={icon.name}
          kind={icon.kind}
          name={icon.name}
          selected={icon.kind === "sheet" ? along(g, DO.doubleClick[0], 100) * (1 - along(g, DO.sheetOpens + 200, 250)) : 0}
          y={icon.y}
        />
      ))}
      <Chrome g={g} />
      <Sheet g={g} />
      <svg
        className="absolute left-0 top-0"
        height={pointer * 1.4}
        style={{ transformOrigin: "0 0", transform: `translate(${pointerX}px, ${pointerY}px) scale(${1 - 0.14 * pressed})` }}
        viewBox="0 0 10 14"
        width={pointer}
      >
        <path d="M0.5 0.5 L0.5 11 L3.2 8.6 L5.2 13 L7 12.2 L5.1 7.9 L8.6 7.9 Z" fill="#111111" stroke="#ffffff" strokeLinejoin="round" strokeWidth={0.8} />
      </svg>
    </div>
  );
}

/** What Chrome shows: the search page, its results, or Acme's pricing. */
function pageAt(g: number): "search" | "results" | "pricing" {
  return g < DO.enter ? "search" : g < DO.pricing ? "results" : "pricing";
}

const TAB_TITLE = { search: "New Tab", results: `${QUERY} - Search`, pricing: "Pricing | Acme" } as const;
const ADDRESS = { search: "", results: QUERY, pricing: "acme.com/pricing" } as const;

/** Xfce's panel along the top: the Applications menu, a button for each window, the one in front lit, and the clock. */
function XfcePanel({ g }: { g: number }) {
  const sheetFront = along(g, DO.sheetOpens, 120);
  return (
    <div className="absolute inset-x-0 top-0 flex items-center" style={{ height: 14, gap: 6, padding: "0 6px", backgroundColor: UI.panel, color: "rgba(255, 255, 255, 0.9)", fontSize: 8 }}>
      <span className="flex items-center" style={{ gap: 4 }}>
        <span style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: "rgba(255, 255, 255, 0.55)" }} />
        Applications
      </span>
      <WindowButton colour={UI.accent} front={1 - sheetFront} label={TAB_TITLE[pageAt(g)]} />
      <WindowButton colour={UI.sheet} front={sheetFront} label={SHEET_FILE} shown={sheetFront} />
      <span className="ml-auto">10:24</span>
    </div>
  );
}

/** A window's button on the panel, lit while its window is in front. */
function WindowButton({ label, colour, front, shown = 1 }: { label: string; colour: string; front: number; shown?: number }) {
  return (
    <span
      className="flex items-center whitespace-nowrap"
      style={{ gap: 3, height: 10, padding: "0 4px", borderRadius: 2, backgroundColor: `rgba(255, 255, 255, ${0.06 + 0.1 * front})`, color: `rgba(255, 255, 255, ${0.6 + 0.3 * front})`, fontSize: 7, opacity: shown }}
    >
      <span className="rounded-full" style={{ width: 5, height: 5, backgroundColor: colour }} />
      {label}
    </span>
  );
}

/** A window's minimise, maximise and close, as Chrome and the spreadsheet both draw them. */
function WindowControls() {
  const glyph = { width: 6, height: 6 } as const;
  return (
    <span className="flex items-center" style={{ gap: 7, color: UI.glyph }}>
      <MinusIcon style={glyph} />
      <StopIcon style={{ width: 5, height: 5 }} />
      <XIcon style={glyph} />
    </span>
  );
}

/** One of the desktop's icons, its name under it, lit while it is selected. */
function DesktopIcon({ name, kind, y, selected }: { name: string; kind: "folder" | "sheet" | "trash"; y: number; selected: number }) {
  return (
    <>
      <span
        className="absolute"
        style={{ left: ICON_X - 30, top: y - 13, width: 60, height: 39, borderRadius: 4, backgroundColor: "rgba(122, 162, 255, 0.38)", border: "1px solid rgba(170, 200, 255, 0.6)", opacity: selected }}
      />
      <span className="absolute grid place-items-center" style={{ left: ICON_X - 10, top: y - 10, width: 20, height: 20 }}>
        {kind === "folder" && <FolderIcon fill="#7aa2ff" style={{ width: 18, height: 18, color: "#cfe0ff" }} />}
        {kind === "trash" && <TrashIcon style={{ width: 16, height: 16, color: "#e6eeff" }} />}
        {kind === "sheet" && (
          // A page with the sheet's green corner and grid.
          <span
            style={{
              width: 16,
              height: 20,
              borderRadius: 1.5,
              backgroundColor: "#ffffff",
              backgroundImage: `linear-gradient(225deg, ${UI.sheet} 0 5px, transparent 5px), repeating-linear-gradient(to bottom, transparent 0 4px, ${UI.grid} 4px 5px)`
            }}
          />
        )}
      </span>
      <span className="absolute text-center font-medium" style={{ left: ICON_X - 32, top: y + 13, width: 64, color: "#ffffff", fontSize: 7.5, lineHeight: "10px", textShadow: "0 1px 2px rgba(0, 0, 0, 0.6)" }}>
        {name}
      </span>
    </>
  );
}

/** Chrome, on the search page, its results, then Acme's pricing, a loading bar running as each page is fetched. */
function Chrome({ g }: { g: number }) {
  const page = pageAt(g);
  const glyph = { width: 8, height: 8, color: UI.glyph } as const;
  return (
    <div className="absolute overflow-hidden" style={{ ...CHROME, borderRadius: 6, backgroundColor: "#ffffff", boxShadow: "0 8px 20px rgba(0, 0, 0, 0.35)" }}>
      <div className="flex items-end" style={{ height: 18, padding: "0 8px", backgroundColor: UI.tabStrip }}>
        <span className="flex items-center" style={{ gap: 4, width: 120, height: 14, padding: "0 7px", borderRadius: "6px 6px 0 0", backgroundColor: "#ffffff", color: UI.tabText, fontSize: 8 }}>
          <span className="shrink-0 rounded-full" style={{ width: 7, height: 7, backgroundColor: page === "pricing" ? UI.accent : UI.grid }} />
          <span className="truncate">{TAB_TITLE[page]}</span>
        </span>
        <PlusIcon style={{ width: 7, height: 7, color: UI.glyph, marginLeft: 6, marginBottom: 3.5 }} />
        <span className="ml-auto self-center">
          <WindowControls />
        </span>
      </div>
      <div className="relative flex items-center" style={{ height: 20, padding: "0 8px", gap: 6 }}>
        <ArrowLeftIcon style={glyph} />
        <ArrowRightIcon style={glyph} />
        <ReloadIcon style={glyph} />
        <span className="flex flex-1 items-center" style={{ height: 12, gap: 4, padding: "0 6px", borderRadius: 6, backgroundColor: UI.omnibox, color: UI.tabText, fontSize: 8.5 }}>
          {page === "pricing" ? <LockIcon style={{ width: 6, height: 6, color: UI.glyph }} /> : <SearchIcon style={{ width: 6, height: 6, color: UI.glyph }} />}
          {ADDRESS[page]}
        </span>
        <EllipsisVerticalIcon style={glyph} />
        <LoadingBar g={g} />
      </div>
      <div className="absolute inset-x-0 bottom-0 overflow-hidden" style={{ top: PAGE_TOP }}>
        {page === "search" && <SearchPage g={g} />}
        {page === "results" && <ResultsPage g={g} />}
        {page === "pricing" && <PricingPage g={g} />}
      </div>
    </div>
  );
}

/** The thin bar under the toolbar that runs while a page loads, as the search is sent and as the result is opened. */
function LoadingBar({ g }: { g: number }) {
  const loads = [DO.enter - 120, DO.clickResult + 20];
  const run = loads.map((at) => ({ grown: along(g, at, 220, outCubic), gone: along(g, at + 200, 120) })).find(({ grown, gone }) => grown > 0 && gone < 1);
  if (run === undefined) return null;
  return <span className="absolute bottom-0 left-0" style={{ height: 1.5, width: `${100 * run.grown}%`, backgroundColor: UI.accent, opacity: 1 - run.gone }} />;
}

/** A page's content coming up as it loads at `at`: a quick fade, the last few px. */
function loaded(g: number, at: number): CSSProperties {
  const shown = along(g, at, 220, outCubic);
  return { opacity: shown, transform: `translateY(${5 * (1 - shown)}px)` };
}

/** The search page: one big box, the query typed into it. */
function SearchPage({ g }: { g: number }) {
  const query = typed(g, QUERY, DO.type, 420);
  const caret = g >= DO.type && (g - DO.type) % 1_000 < 600;
  return (
    <div className="flex h-full flex-col items-center" style={{ paddingTop: 30, gap: 10 }}>
      <span className="font-semibold" style={{ color: UI.text, fontSize: 16, letterSpacing: "-0.02em" }}>
        Search
      </span>
      <span className="flex items-center" style={{ width: 170, height: 24, gap: 6, padding: "0 10px", borderRadius: 12, border: `1px solid ${UI.grid}`, boxShadow: "0 1px 4px rgba(32, 33, 36, 0.12)", color: UI.text, fontSize: 11 }}>
        <SearchIcon style={{ width: 10, height: 10, color: UI.glyph }} />
        {query.length > 0 ? query : <span style={{ color: UI.secondary }}>Search the web</span>}
        {caret && <span style={{ width: 1, height: 11, marginLeft: -5, backgroundColor: UI.text }} />}
      </span>
      <span className="flex" style={{ gap: 6 }}>
        {["Search", "News", "Images"].map((label) => (
          <span key={label} style={{ padding: "2px 7px", borderRadius: 4, backgroundColor: "#f8f9fa", border: `1px solid ${UI.omnibox}`, color: UI.tabText, fontSize: 7 }}>
            {label}
          </span>
        ))}
      </span>
    </div>
  );
}

/** The search's results: the query, how many, and the results, the first one Acme's pricing page. */
function ResultsPage({ g }: { g: number }) {
  const hover = along(g, DO.toResult + 250, 120);
  return (
    <div style={{ padding: "6px 14px", ...loaded(g, DO.enter) }}>
      <span className="flex items-center" style={{ width: 150, height: 14, gap: 4, padding: "0 7px", borderRadius: 7, border: `1px solid ${UI.grid}`, color: UI.text, fontSize: 7.5 }}>
        <SearchIcon style={{ width: 6, height: 6, color: UI.glyph }} />
        {QUERY}
      </span>
      <div style={{ marginTop: 4, marginBottom: 6, color: UI.secondary, fontSize: 6.5 }}>About 2,400 results</div>
      {RESULTS.map((result, index) => (
        <div key={result.title} style={{ marginBottom: 7 }}>
          <div className="flex items-center" style={{ gap: 4, color: UI.url, fontSize: 7, lineHeight: "9px" }}>
            <span className="grid shrink-0 place-items-center rounded-full text-white" style={{ width: 8, height: 8, backgroundColor: result.colour, fontSize: 5 }}>
              {result.site[0]}
            </span>
            {result.url}
          </div>
          <div style={{ color: UI.link, fontSize: 10.5, lineHeight: "13px", textDecoration: index === 0 && hover > 0.5 ? "underline" : "none" }}>{result.title}</div>
          <div className="truncate" style={{ color: UI.secondary, fontSize: 7.5, lineHeight: "10px" }}>
            {result.snippet}
          </div>
        </div>
      ))}
    </div>
  );
}

/** Acme's pricing page: its bar, the heading, and three plans, the popular one picked out. */
function PricingPage({ g }: { g: number }) {
  return (
    <div>
      <div className="flex items-center" style={{ height: 16, gap: 8, padding: "0 12px", borderBottom: `1px solid ${UI.omnibox}`, ...loaded(g, DO.pricing) }}>
        <span className="flex items-center font-semibold" style={{ gap: 3, color: UI.text, fontSize: 8 }}>
          <span style={{ width: 7, height: 7, borderRadius: 2, backgroundColor: UI.accent }} />
          acme
        </span>
        {["Product", "Pricing", "Docs"].map((link) => (
          <span key={link} style={{ color: link === "Pricing" ? UI.text : UI.secondary, fontSize: 6.5, fontWeight: link === "Pricing" ? 600 : 400 }}>
            {link}
          </span>
        ))}
        <span className="ml-auto" style={{ padding: "1px 5px", borderRadius: 3, border: `1px solid ${UI.grid}`, color: UI.tabText, fontSize: 6 }}>
          Sign in
        </span>
      </div>
      <div style={{ padding: "6px 12px 0", ...loaded(g, DO.pricing + 40) }}>
        <div className="font-semibold" style={{ color: UI.text, fontSize: 13, lineHeight: "16px" }}>
          Pricing
        </div>
        <div style={{ color: UI.secondary, fontSize: 7.5 }}>Simple plans for every team</div>
      </div>
      <div className="flex" style={{ padding: "8px 12px 0", gap: 6 }}>
        {PLANS.map((plan, index) => (
          <div
            className="relative flex flex-1 flex-col items-center"
            key={plan.name}
            style={{
              padding: "7px 4px 6px",
              gap: 2,
              borderRadius: 6,
              border: `1px solid ${plan.popular ? UI.accent : UI.grid}`,
              boxShadow: plan.popular ? "0 4px 12px rgba(47, 91, 234, 0.18)" : "none",
              ...loaded(g, DO.pricing + 80 + 60 * index)
            }}
          >
            {plan.popular && (
              <span className="absolute font-medium text-white" style={{ top: -5, padding: "0 4px", borderRadius: 4, backgroundColor: UI.accent, fontSize: 5.5, lineHeight: "9px" }}>
                Popular
              </span>
            )}
            <span style={{ color: plan.popular ? UI.accent : UI.secondary, fontSize: 8, fontWeight: 500 }}>{plan.name}</span>
            <span className="font-semibold" style={{ color: UI.text, fontSize: 17, lineHeight: "19px", letterSpacing: "-0.02em" }}>
              {plan.price}
            </span>
            <span style={{ color: UI.secondary, fontSize: 6.5 }}>per month</span>
            <span
              className="font-medium"
              style={{ marginTop: 3, padding: "1px 6px", borderRadius: 3, fontSize: 6, backgroundColor: plan.popular ? UI.accent : "#ffffff", color: plan.popular ? "#ffffff" : UI.tabText, border: `1px solid ${plan.popular ? UI.accent : UI.grid}` }}
            >
              Get started
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Which of Acme's cells is selected, and what the formula bar shows for it, until the chart is wanted. */
function selectionAt(g: number): { column: number; text: string } | null {
  if (g < DO.clickCell || g >= DO.clickInsert) return null;
  const column = ACME_ROW.findLastIndex((cell, index) => index === 0 || g >= cell.at - 60);
  const cell = ACME_ROW[column]!;
  return { column, text: typed(g, cell.text, cell.at, cell.ms) };
}

/** What row `row` of the sheet holds at `g`: Acme's row as it is typed, and empty rows after it. */
function cellsOf(g: number, row: number): readonly string[] {
  if (row <= SHEET_ROWS.length) return SHEET_ROWS[row - 1]!;
  if (row === 4) return ACME_ROW.map((cell) => typed(g, cell.text, cell.at, cell.ms));
  return [];
}

/**
 * The spreadsheet app, opening out of the file's corner: its menus, its
 * toolbar, the formula bar naming the cell, the grid, Acme's row typed in a
 * cell at a time with the selection moving along it, then Insert opened,
 * Chart chosen, and the chart placed on the sheet, still selected for a
 * moment.
 */
function Sheet({ g }: { g: number }) {
  const open = along(g, DO.sheetOpens, 340, outCubic);
  if (open <= 0) return null;
  const selection = selectionAt(g);
  const menuOpen = along(g, DO.clickInsert + 20, 120) * (1 - along(g, DO.clickChart + 50, 100));
  const columnLeft = (column: number) => GRID.rowHeader + GRID.columns.slice(0, column).reduce((sum, width) => sum + width, 0);
  return (
    <div
      className="absolute overflow-hidden"
      style={{
        ...SHEET,
        borderRadius: 5,
        backgroundColor: "#ffffff",
        boxShadow: "0 10px 24px rgba(0, 0, 0, 0.4)",
        opacity: along(g, DO.sheetOpens, 120),
        transformOrigin: "0% 30%",
        transform: `scale(${mix(0.9, 1, open)})`
      }}
    >
      <div className="relative flex items-center justify-center" style={{ height: 16, backgroundColor: "#ececec", color: UI.tabText, fontSize: 8 }}>
        {SHEET_FILE}
        <span className="absolute" style={{ right: 6 }}>
          <WindowControls />
        </span>
      </div>
      {/* The menus, Insert lit while its menu is open. */}
      <div className="flex items-center" style={{ height: 12, gap: 2, padding: "0 4px", backgroundColor: "#f6f6f6", color: UI.tabText, fontSize: 7 }}>
        {["File", "Edit", "View", "Insert", "Format", "Data"].map((item) => (
          <span key={item} style={{ padding: "1px 3px", borderRadius: 2, backgroundColor: item === "Insert" ? `rgba(232, 234, 237, ${menuOpen})` : "transparent" }}>
            {item}
          </span>
        ))}
      </div>
      <div className="flex items-center" style={{ height: 14, gap: 7, padding: "0 8px", borderBottom: `1px solid ${UI.grid}`, color: UI.glyph }}>
        <UndoIcon style={{ width: 8, height: 8 }} />
        <span style={{ width: 1, height: 8, backgroundColor: UI.grid }} />
        <BoldIcon style={{ width: 8, height: 8 }} />
        <ItalicIcon style={{ width: 8, height: 8 }} />
        <span style={{ width: 1, height: 8, backgroundColor: UI.grid }} />
        <AlignLeftIcon style={{ width: 8, height: 8 }} />
        <span style={{ width: 1, height: 8, backgroundColor: UI.grid }} />
        <ChartColumnIcon style={{ width: 8, height: 8 }} />
        <SigmaIcon style={{ width: 8, height: 8 }} />
      </div>
      <div className="flex items-center" style={{ height: 14, gap: 6, padding: "0 6px", borderBottom: `1px solid ${UI.grid}`, color: UI.text, fontSize: 7.5 }}>
        <span className="text-center" style={{ width: 24, padding: "0 2px", borderRadius: 2, border: `1px solid ${UI.grid}`, color: UI.tabText, fontSize: 7 }}>
          {selection === null ? "A1" : `${COLUMNS[selection.column]}4`}
        </span>
        <span className="italic" style={{ color: UI.glyph }}>
          fx
        </span>
        {selection?.text}
      </div>
      {/* The grid: the column letters, then the rows, each with its number, the selected cell's letter and number lit. */}
      <div className="absolute" style={{ left: GRID.left, top: GRID.top }}>
        <div className="flex" style={{ height: GRID.head }}>
          {["", ...COLUMNS].map((letter, index) => (
            <span
              className="grid shrink-0 place-items-center"
              key={letter || "corner"}
              style={{
                width: index === 0 ? GRID.rowHeader : GRID.columns[index - 1],
                borderRight: `1px solid ${UI.grid}`,
                borderBottom: `1px solid ${UI.grid}`,
                backgroundColor: selection !== null && index === selection.column + 1 ? UI.gridHeadActive : UI.gridHead,
                color: UI.secondary,
                fontSize: 6.5
              }}
            >
              {letter}
            </span>
          ))}
        </div>
        {[1, 2, 3, 4, 5, 6].map((row) => {
          const cells = cellsOf(g, row);
          return (
            <div className="flex" key={row} style={{ height: GRID.row }}>
              <span
                className="grid shrink-0 place-items-center"
                style={{ width: GRID.rowHeader, borderRight: `1px solid ${UI.grid}`, borderBottom: `1px solid ${UI.grid}`, backgroundColor: selection !== null && row === 4 ? UI.gridHeadActive : UI.gridHead, color: UI.secondary, fontSize: 6.5 }}
              >
                {row}
              </span>
              {GRID.columns.map((width, column) => (
                <span
                  className="flex shrink-0 items-center truncate"
                  key={column}
                  style={{
                    width,
                    padding: "0 4px",
                    justifyContent: column === 2 ? "flex-end" : "flex-start",
                    borderRight: `1px solid ${UI.grid}`,
                    borderBottom: `1px solid ${UI.grid}`,
                    color: UI.text,
                    fontSize: 7.5,
                    fontWeight: row === 1 ? 600 : 400
                  }}
                >
                  {cells[column] ?? ""}
                </span>
              ))}
            </div>
          );
        })}
        {selection && (
          <span
            className="absolute"
            style={{ left: columnLeft(selection.column) - 1, top: GRID.head + GRID.row * 3 - 1, width: GRID.columns[selection.column]! + 1, height: GRID.row + 1, border: `1.5px solid ${UI.selection}` }}
          />
        )}
      </div>
      <Chart g={g} />
      <InsertMenu g={g} shown={menuOpen} />
      {/* The sheet's tab along the bottom. */}
      <div className="absolute inset-x-0 bottom-0 flex items-center" style={{ height: 14, gap: 4, padding: "0 6px", borderTop: `1px solid ${UI.grid}`, backgroundColor: UI.gridHead, fontSize: 7 }}>
        <PlusIcon style={{ width: 7, height: 7, color: UI.glyph }} />
        <span style={{ padding: "1px 6px", borderRadius: "0 0 3px 3px", backgroundColor: "#ffffff", color: UI.sheet, fontWeight: 500, boxShadow: "0 1px 2px rgba(0, 0, 0, 0.12)" }}>
          Sheet1
        </span>
      </div>
    </div>
  );
}

/** The Insert menu, dropped down under Insert, Chart lit as the pointer comes to it. */
function InsertMenu({ g, shown }: { g: number; shown: number }) {
  if (shown <= 0) return null;
  const lit = along(g, DO.toChart + 120, 100);
  return (
    <div
      className="absolute"
      style={{
        left: INSERT_MENU.left,
        top: INSERT_MENU.top,
        width: INSERT_MENU.width,
        padding: "3px 0",
        borderRadius: 4,
        border: `1px solid ${UI.grid}`,
        backgroundColor: "#ffffff",
        boxShadow: "0 4px 10px rgba(0, 0, 0, 0.18)",
        opacity: shown,
        transform: `translateY(${-3 * (1 - shown)}px)`
      }}
    >
      {INSERT_ITEMS.map((item) => (
        <div
          className="flex items-center"
          key={item}
          style={{ height: INSERT_MENU.row, gap: 4, padding: "0 7px", color: UI.text, fontSize: 7, backgroundColor: item === CHOSEN ? `rgba(232, 234, 237, ${lit})` : "transparent" }}
        >
          {item === CHOSEN && <ChartColumnIcon style={{ width: 7, height: 7, color: UI.glyph }} />}
          {item === CHOSEN ? item : <span style={{ marginLeft: 11 }}>{item}</span>}
        </div>
      ))}
    </div>
  );
}

/** The chart, placed on the sheet: its bars growing one after another, its handles showing it is selected, for a moment. */
function Chart({ g }: { g: number }) {
  const placed = along(g, DO.chart, 220, outCubic);
  if (placed <= 0) return null;
  const handles = 1 - along(g, DO.chart + 700, 250);
  return (
    <div
      className="absolute flex flex-col"
      style={{
        ...CHART,
        padding: 5,
        border: `1px solid ${handles > 0 ? `rgba(26, 115, 232, ${0.6 * handles + 0.2})` : UI.grid}`,
        backgroundColor: "#ffffff",
        opacity: placed,
        transform: `scale(${mix(0.92, 1, placed)})`
      }}
    >
      <span className="text-center" style={{ color: UI.text, fontSize: 6.5, fontWeight: 600 }}>
        Price by company
      </span>
      <div className="flex flex-1 items-end" style={{ gap: 6, padding: "3px 3px 0", borderBottom: `1px solid ${UI.grid}` }}>
        {BARS.map((bar, index) => {
          const grown = along(g, DO.chart + 120 + 90 * index, 480, outCubic);
          return (
            <div className="flex flex-1 flex-col items-center justify-end" key={bar.name} style={{ gap: 1, height: "100%" }}>
              <span style={{ color: UI.text, fontSize: 5.5, opacity: grown }}>${bar.price}</span>
              <span style={{ width: "100%", height: 40 * (bar.price / BAR_MAX) * grown, borderRadius: "1.5px 1.5px 0 0", backgroundColor: index === BARS.length - 1 ? UI.accent : "#9db4f5" }} />
            </div>
          );
        })}
      </div>
      <div className="flex" style={{ gap: 6, padding: "1px 3px 0" }}>
        {BARS.map((bar) => (
          <span className="flex-1 truncate text-center" key={bar.name} style={{ color: UI.secondary, fontSize: 5 }}>
            {bar.name}
          </span>
        ))}
      </div>
      {/* Its handles, at the corners, while it is still selected. */}
      {handles > 0 &&
        ([[0, 0], [1, 0], [0, 1], [1, 1]] as const).map(([x, y]) => (
          <span
            className="absolute"
            key={`${x}${y}`}
            style={{ left: `calc(${100 * x}% - 2px)`, top: `calc(${100 * y}% - 2px)`, width: 4, height: 4, border: `1px solid ${UI.selection}`, backgroundColor: "#ffffff", opacity: handles }}
          />
        ))}
    </div>
  );
}
