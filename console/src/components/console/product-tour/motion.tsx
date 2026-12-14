"use client";

import { useEffect, useState, type ComponentType, type CSSProperties, type ReactNode, type SVGProps } from "react";
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "motion/react";
import {
  BadgeDollarIcon,
  CheckIcon,
  HashIcon,
  PointerIcon,
  ScrollTextIcon,
  SendIcon,
  type IconComponent
} from "@/components/ui/icons";

import { PuffleMark } from "@/components/puffle-mark";
import type { ProductTourAnimation } from "@/lib/product-tour";
import { cn } from "@/lib/utils";
import { GmailMark, SlackMark, StripeMark } from "../brand-icons";
import { AgentsStoryMotion } from "./agents-story";
import { ComputerStoryMotion } from "./computer-story";
import { PluginsStoryMotion } from "./plugins-story";
import { SkillsStoryMotion } from "./skills-story";
import { WelcomeStoryMotion } from "./welcome-story";

/**
 * The motion graphics a first-run tip can open with. Each one runs a few
 * everyday jobs from the automations directory in quick succession, in the
 * apps' own colours. Both share one stage, one size of tile and one headline,
 * and every part is placed from the numbers below, so the beams meet the
 * tiles exactly. Reduced motion shows the first job, still, and a tab in the
 * background holds the loop where it is.
 */

type Mark = ComponentType<SVGProps<SVGSVGElement>>;

/** The stage, in pixels: tips draw it 262 wide and 136 tall. */
const ROW_Y = 50;
const NODE = 32;
const EDGE = 12;
const BADGE_TOP = ROW_Y + NODE / 2 + 8;

const SPRING = { type: "spring", stiffness: 420, damping: 28 } as const;
const SPARKS = [0, 60, 120, 180, 240, 300] as const;

/** Where a node of the row sits, given the x of its centre. */
function nodeAt(centerX: number): CSSProperties {
  return { left: centerX - NODE / 2, top: ROW_Y - NODE / 2, width: NODE, height: NODE };
}

/** Which job is on screen, and a tick that changes each time a job starts. */
function useBeat(count: number, beatMs: number): { index: number; tick: number } {
  const reduced = useReducedMotion() === true;
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (reduced) return;
    // A tab in the background draws no frames, so the loop waits for it rather
    // than queueing jobs that would all play at once on return.
    const timer = window.setInterval(() => {
      if (!document.hidden) setTick((current) => current + 1);
    }, beatMs);
    return () => window.clearInterval(timer);
  }, [beatMs, reduced]);

  return { index: tick % count, tick };
}

function Stage({ color, className, children }: { color: string; className?: string; children: ReactNode }) {
  return (
    <MotionConfig reducedMotion="user">
      <div
        aria-hidden="true"
        className={cn("relative overflow-hidden rounded-[var(--puffle-radius-md)] bg-[var(--puffle-tray)] select-none", className)}
      >
        {/* The glow takes each app's colour, drifting behind everything. */}
        <motion.div
          animate={{ backgroundColor: color, x: [0, 14, 0], y: [0, -8, 0] }}
          className="absolute -right-10 -top-12 size-44 rounded-full opacity-25 blur-2xl"
          transition={{ backgroundColor: { duration: 0.5 }, x: { duration: 4, repeat: Infinity }, y: { duration: 4, repeat: Infinity } }}
        />
        <motion.div
          animate={{ x: [0, -10, 0], y: [0, 8, 0] }}
          className="absolute -bottom-16 -left-10 size-40 rounded-full bg-[#404040] opacity-15 blur-2xl"
          transition={{ duration: 5, repeat: Infinity }}
        />
        {children}
      </div>
    </MotionConfig>
  );
}

/** One bar per job, white while waiting and filling dark as it runs, like stories. */
function StoryBars({ count, index, tick, beatMs }: { count: number; index: number; tick: number; beatMs: number }) {
  return (
    <div className="absolute flex gap-1" style={{ left: EDGE, right: EDGE, top: 10 }}>
      {Array.from({ length: count }, (_, position) => (
        <span className="h-[3px] flex-1 overflow-hidden rounded-full bg-tip-bar" key={position}>
          <motion.span
            animate={{ width: position <= index ? "100%" : "0%" }}
            className="block h-full rounded-full bg-tip-bar-fill"
            initial={{ width: position < index ? "100%" : "0%" }}
            key={`${position}-${Math.floor(tick / count)}-${position === index}`}
            transition={{ duration: position === index ? beatMs / 1000 : 0, ease: "linear" }}
          />
        </span>
      ))}
    </div>
  );
}

/** A white tile holding an app's mark or an icon; it swaps in when its job starts and jumps when work lands. */
function Tile({ id, centerX, jumpAt, color, tick, children }: {
  id: string;
  centerX: number;
  /** Seconds into the job when the tile jumps and bursts, or null to stay still. */
  jumpAt: number | null;
  color: string;
  tick: number;
  children: ReactNode;
}) {
  return (
    <div className="absolute" style={nodeAt(centerX)}>
      <AnimatePresence initial={false}>
        <motion.div
          animate={{ opacity: 1, scale: 1, y: 0 }}
          className="absolute inset-0 flex items-center justify-center rounded-[9px] border border-tip-tile-border bg-tip-tile text-puffle shadow-[0_6px_16px_-8px_rgba(0,0,0,0.35)]"
          exit={{ opacity: 0, scale: 0.7, y: -6, transition: { duration: 0.18 } }}
          initial={{ opacity: 0, scale: 0.6, y: 8 }}
          key={id}
          transition={SPRING}
        >
          {children}
        </motion.div>
      </AnimatePresence>
      {jumpAt !== null && (
        <>
          {SPARKS.map((angle) => (
            <motion.span
              animate={{
                x: Math.cos((angle * Math.PI) / 180) * 24,
                y: Math.sin((angle * Math.PI) / 180) * 24,
                opacity: [0, 1, 0],
                scale: [0.4, 1, 0.4]
              }}
              className="absolute left-1/2 top-1/2 -ml-[2px] -mt-[2px] size-1 rounded-full"
              initial={{ x: 0, y: 0, opacity: 0 }}
              key={`${angle}-${tick}`}
              style={{ backgroundColor: color }}
              transition={{ delay: jumpAt, duration: 0.5, ease: "easeOut" }}
            />
          ))}
        </>
      )}
    </div>
  );
}

/** Puffle, the hub, breathing out a ring each time it takes on work. */
function Hub({ tick, centerX, delay = 0 }: { tick: number; centerX: number; delay?: number }) {
  return (
    <div className="absolute" style={nodeAt(centerX)}>
      <motion.span
        animate={{ scale: [1, 1.7], opacity: [0.5, 0] }}
        className="absolute inset-0 rounded-full border-2 border-[#404040]"
        initial={{ opacity: 0 }}
        key={`ring-${tick}`}
        transition={{ delay, duration: 0.9, ease: "easeOut" }}
      />
      <motion.div
        animate={{ scale: [1, 0.9, 1.06, 1] }}
        className="relative flex size-full items-center justify-center rounded-full bg-[#404040] text-white shadow-[0_6px_16px_-6px_#404040]"
        key={`hub-${tick}`}
        transition={{ delay, duration: 0.45, times: [0, 0.3, 0.7, 1] }}
      >
        <PuffleMark animate="bob" className="size-5" />
      </motion.div>
    </div>
  );
}

/** A beam from one node to the next, drawn in the job's colour with a spark running along it. */
function Beam({ tick, color, from, to, delay }: { tick: number; color: string; from: number; to: number; delay: number }) {
  const start = from + NODE / 2 + 4;
  const end = to - NODE / 2 - 4;
  return (
    <>
      <line stroke="var(--puffle-control)" strokeDasharray="3 4" strokeWidth={1.5} x1={start} x2={end} y1={ROW_Y} y2={ROW_Y} />
      <motion.line
        animate={{ pathLength: 1 }}
        initial={{ pathLength: 0 }}
        key={`beam-${from}-${tick}`}
        stroke={color}
        strokeLinecap="round"
        strokeWidth={2}
        transition={{ delay, duration: 0.3, ease: "easeOut" }}
        x1={start}
        x2={end}
        y1={ROW_Y}
        y2={ROW_Y}
      />
      <motion.circle
        animate={{ cx: [start, end], opacity: [0, 1, 1, 0] }}
        cy={ROW_Y}
        fill={color}
        initial={{ cx: start, opacity: 0 }}
        key={`spark-${from}-${tick}`}
        r={3}
        transition={{ delay, duration: 0.35, ease: "easeIn" }}
      />
    </>
  );
}

/** A small pill under a node: what set a job off, or what it produced. */
function Badge({ id, delay, place, Icon, color, children }: {
  id: string;
  delay: number;
  place: CSSProperties;
  Icon: IconComponent;
  color: string;
  children: ReactNode;
}) {
  return (
    <div className="absolute" style={{ top: BADGE_TOP, ...place }}>
      <AnimatePresence initial={false}>
        <motion.div
          animate={{ opacity: 1, scale: 1, y: 0 }}
          className="absolute top-0 inline-flex h-4 items-center gap-1 whitespace-nowrap rounded-full border border-tip-tile-border bg-tip-tile px-1.5 text-[9px] font-medium leading-3 text-puffle shadow-[0_4px_10px_-6px_rgba(0,0,0,0.3)]"
          exit={{ opacity: 0, scale: 0.85, transition: { duration: 0.15 } }}
          initial={{ opacity: 0, scale: 0.5, y: 6 }}
          key={id}
          style={place.right !== undefined ? { right: 0 } : { left: 0 }}
          transition={{ ...SPRING, delay }}
        >
          <Icon className="size-2.5" style={{ color }} />
          {children}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

/** The headline: what Puffle just did, set word by word, in the tip title's size. */
function Headline({ id, words }: { id: string; words: readonly string[] }) {
  return (
    <div className="absolute h-5 overflow-hidden" style={{ left: EDGE, right: EDGE, bottom: EDGE }}>
      <AnimatePresence initial={false}>
        <motion.p
          className="absolute inset-0 flex gap-[0.28em] whitespace-nowrap text-item-title text-puffle"
          exit={{ opacity: 0, y: -12, transition: { duration: 0.18 } }}
          key={id}
        >
          {words.map((word, position) => (
            <motion.span
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              initial={{ opacity: 0, y: 14, filter: "blur(4px)" }}
              key={`${word}-${position}`}
              transition={{ ...SPRING, delay: 0.05 + position * 0.06 }}
            >
              {word}
            </motion.span>
          ))}
        </motion.p>
      </AnimatePresence>
    </div>
  );
}

interface WelcomeBeat {
  key: string;
  Mark: Mark;
  words: readonly string[];
  result: string;
  ResultIcon: IconComponent;
  /** The app's own colour, for the glow, the beam and the result. */
  color: string;
}

/** Three everyday jobs from the automations directory: customers, money, the team. */
const WELCOME_BEATS: readonly WelcomeBeat[] = [
  { key: "gmail", Mark: GmailMark, words: ["Answers", "customer", "emails"], result: "14 replies sent", ResultIcon: SendIcon, color: "#ea4335" },
  { key: "stripe", Mark: StripeMark, words: ["Recovers", "failed", "payments"], result: "$4,210 recovered", ResultIcon: BadgeDollarIcon, color: "#635bff" },
  { key: "slack", Mark: SlackMark, words: ["Sends", "the", "morning", "brief"], result: "Posted in #team", ResultIcon: HashIcon, color: "#e01e5a" }
];
const WELCOME_BEAT_MS = 1_900;
const WELCOME_HUB_X = 36;
const WELCOME_APP_X = 226;

/**
 * The welcome card: Puffle sends work out to the tools a team already uses,
 * three jobs in a row. A beam runs to the app and the result lands under it.
 */
function PuffleMotion({ className }: { className?: string }) {
  const { index, tick } = useBeat(WELCOME_BEATS.length, WELCOME_BEAT_MS);
  const beat = WELCOME_BEATS[index]!;

  return (
    <Stage className={className} color={beat.color}>
      <StoryBars beatMs={WELCOME_BEAT_MS} count={WELCOME_BEATS.length} index={index} tick={tick} />
      <svg className="absolute inset-0 size-full">
        <Beam color={beat.color} delay={0.15} from={WELCOME_HUB_X} tick={tick} to={WELCOME_APP_X} />
      </svg>
      <Hub centerX={WELCOME_HUB_X} tick={tick} />
      <Tile centerX={WELCOME_APP_X} color={beat.color} id={beat.key} jumpAt={0.5} tick={tick}>
        <beat.Mark className="size-4" />
      </Tile>
      <Badge Icon={beat.ResultIcon} color={beat.color} delay={0.55} id={`result-${beat.key}`} place={{ right: EDGE }}>
        {beat.result}
      </Badge>
      <Headline id={beat.key} words={beat.words} />
    </Stage>
  );
}

interface ComputerBeat {
  key: string;
  url: string;
  words: readonly string[];
  color: string;
}

/** What Puffle does on its computer for one answer: search, read, then write. */
const COMPUTER_BEATS: readonly ComputerBeat[] = [
  { key: "search", url: "google.com/search?q=competitors", words: ["Searching", "the", "web"], color: "#4285f4" },
  { key: "read", url: "acme.com/pricing", words: ["Reading", "12", "pages"], color: "#10b981" },
  { key: "write", url: "Your answer", words: ["Writing", "your", "answer"], color: "#404040" }
];
const COMPUTER_BEAT_MS = 1_900;
const BROWSER: CSSProperties = { left: EDGE, right: EDGE, top: 22, height: 76 };

/** A few lines of a page, drawn as bars of different lengths. */
function PageLines({ widths }: { widths: readonly number[] }) {
  return (
    <div className="space-y-1.5">
      {widths.map((width, position) => (
        <span className="block h-1 rounded-full bg-[var(--puffle-control)]" key={position} style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

/**
 * The computer tip: Puffle's own browser at work on the answer the person
 * just got. It searches, clicks a result, reads down the page, and writes.
 */
function ComputerMotion({ className }: { className?: string }) {
  const { index, tick } = useBeat(COMPUTER_BEATS.length, COMPUTER_BEAT_MS);
  const beat = COMPUTER_BEATS[index]!;

  return (
    <Stage className={className} color={beat.color}>
      <StoryBars beatMs={COMPUTER_BEAT_MS} count={COMPUTER_BEATS.length} index={index} tick={tick} />
      <div
        className="absolute flex flex-col overflow-hidden rounded-[8px] border border-tip-tile-border bg-tip-tile shadow-[0_6px_16px_-8px_rgba(0,0,0,0.3)]"
        style={BROWSER}
      >
        <div className="flex h-[18px] shrink-0 items-center gap-1 border-b border-[var(--puffle-border)] px-1.5">
          {[0, 1, 2].map((dot) => <span className="size-1 rounded-full bg-[var(--puffle-control)]" key={dot} />)}
          <span className="ml-1 h-3 flex-1 truncate rounded-full bg-[var(--puffle-chip)] px-1.5 text-[8px] leading-3 text-puffle-muted">
            {beat.url}
          </span>
        </div>
        <div className="relative flex-1 overflow-hidden">
          <AnimatePresence initial={false}>
            <motion.div
              animate={{ opacity: 1 }}
              className="absolute inset-0 p-2"
              exit={{ opacity: 0, transition: { duration: 0.15 } }}
              initial={{ opacity: 0 }}
              key={`${beat.key}-${tick}`}
            >
              {beat.key === "search" && (
                <div className="relative space-y-1">
                  {[0, 1, 2].map((row) => (
                    <motion.div
                      animate={{ backgroundColor: row === 1 ? ["rgba(0,0,0,0)", "rgba(0,0,0,0)", "var(--puffle-chip)"] : "rgba(0,0,0,0)" }}
                      className="space-y-1 rounded-[4px] px-1 py-0.5"
                      key={row}
                      transition={{ duration: 1, times: [0, 0.85, 1] }}
                    >
                      <span className="block h-1 w-[55%] rounded-full" style={{ backgroundColor: beat.color }} />
                      <span className="block h-1 w-[85%] rounded-full bg-[var(--puffle-control)]" />
                    </motion.div>
                  ))}
                  <motion.span
                    animate={{ left: ["88%", "46%"], top: ["80%", "42%"], scale: [1, 1, 0.8, 1] }}
                    className="absolute"
                    initial={{ left: "88%", top: "80%" }}
                    transition={{ duration: 0.9, ease: "easeInOut", scale: { duration: 1.1, times: [0, 0.75, 0.85, 1] } }}
                  >
                    <PointerIcon className="size-3 fill-[var(--puffle-text)] text-tip-tile" />
                  </motion.span>
                </div>
              )}
              {beat.key === "read" && (
                <motion.div animate={{ y: [0, -26] }} transition={{ duration: 1.7, ease: "easeInOut" }}>
                  <span className="mb-1.5 block h-1.5 w-[45%] rounded-full" style={{ backgroundColor: beat.color }} />
                  <PageLines widths={[92, 80, 88, 64, 90, 76, 84, 58]} />
                </motion.div>
              )}
              {beat.key === "write" && (
                <div className="space-y-1.5">
                  {[48, 90, 82, 70].map((width, line) => (
                    <motion.span
                      animate={{ width: `${width}%` }}
                      className="block rounded-full"
                      initial={{ width: "0%" }}
                      key={line}
                      style={{ height: line === 0 ? 6 : 4, backgroundColor: line === 0 ? beat.color : "var(--puffle-control)" }}
                      transition={{ delay: 0.1 + line * 0.25, duration: 0.35, ease: "easeOut" }}
                    />
                  ))}
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
      <Headline id={beat.key} words={beat.words} />
    </Stage>
  );
}

const SKILL_NAMES = ["Weekly report", "Client onboarding", "Invoice follow-up"] as const;
const SKILL_STEPS = ["Create the welcome doc", "Book the kickoff call", "Send the checklist"] as const;
const SKILLS_BEATS = [
  { key: "slash", words: ["Type", "/", "in", "any", "chat"] },
  { key: "pick", words: ["Pick", "a", "playbook"] },
  { key: "run", words: ["I", "follow", "its", "steps"] }
] as const;
const SKILLS_BEAT_MS = 1_900;
const SKILLS_COLOR = "#404040";

/**
 * The skills tip: a playbook used in a chat. The person types /, picks
 * "Client onboarding" from the menu, and Puffle works through its steps.
 */
function SkillsMotion({ className }: { className?: string }) {
  const { index, tick } = useBeat(SKILLS_BEATS.length, SKILLS_BEAT_MS);
  const beat = SKILLS_BEATS[index]!;

  return (
    <Stage className={className} color={SKILLS_COLOR}>
      <StoryBars beatMs={SKILLS_BEAT_MS} count={SKILLS_BEATS.length} index={index} tick={tick} />
      {/* Above the chat box: the menu of playbooks, then the steps being done. */}
      <div className="absolute" style={{ left: EDGE, right: EDGE, top: 22, height: 50 }}>
        <AnimatePresence initial={false}>
          {beat.key === "pick" && (
            <motion.ul
              animate={{ opacity: 1, y: 0 }}
              className="absolute bottom-0 left-0 w-[150px] rounded-[8px] border border-tip-tile-border bg-tip-tile p-0.5 shadow-[0_6px_16px_-8px_rgba(0,0,0,0.3)]"
              exit={{ opacity: 0, y: 4, transition: { duration: 0.15 } }}
              initial={{ opacity: 0, y: 8 }}
              key={`menu-${tick}`}
              transition={SPRING}
            >
              {SKILL_NAMES.map((name, position) => (
                <motion.li
                  animate={{ backgroundColor: position === 1 ? ["rgba(0,0,0,0)", "var(--puffle-chip)"] : "rgba(0,0,0,0)" }}
                  className="flex h-[14px] items-center gap-1 rounded-[4px] px-1 text-[9px] leading-3 text-puffle"
                  key={name}
                  transition={{ delay: 0.5, duration: 0.2 }}
                >
                  <ScrollTextIcon className="size-2.5 shrink-0 text-puffle-muted" />
                  {name}
                </motion.li>
              ))}
            </motion.ul>
          )}
          {beat.key === "run" && (
            <motion.ul
              animate={{ opacity: 1 }}
              className="absolute bottom-0 left-0 space-y-0.5"
              exit={{ opacity: 0, transition: { duration: 0.15 } }}
              initial={{ opacity: 0 }}
              key={`steps-${tick}`}
            >
              {SKILL_STEPS.map((stepText, position) => (
                <motion.li
                  animate={{ opacity: 1, x: 0 }}
                  className="flex h-[14px] items-center gap-1 text-[9px] leading-3 text-puffle"
                  initial={{ opacity: 0, x: -6 }}
                  key={stepText}
                  transition={{ ...SPRING, delay: 0.15 + position * 0.35 }}
                >
                  <CheckIcon className="size-2.5 shrink-0" style={{ color: SKILLS_COLOR }} />
                  {stepText}
                </motion.li>
              ))}
            </motion.ul>
          )}
        </AnimatePresence>
      </div>
      {/* The chat box: a slash, then the picked playbook. */}
      <div
        className="absolute flex items-center gap-1 rounded-[8px] border border-tip-tile-border bg-tip-tile px-2 text-[9px] leading-3 text-puffle shadow-[0_6px_16px_-8px_rgba(0,0,0,0.3)]"
        style={{ left: EDGE, right: EDGE, top: 76, height: 22 }}
      >
        {beat.key === "run" ? (
          <motion.span
            animate={{ opacity: 1, scale: 1 }}
            className="inline-flex h-4 items-center gap-1 rounded-full px-1.5 font-medium text-white"
            initial={{ opacity: 0, scale: 0.6 }}
            key={`chip-${tick}`}
            style={{ backgroundColor: SKILLS_COLOR }}
            transition={SPRING}
          >
            <ScrollTextIcon className="size-2.5" /> Client onboarding
          </motion.span>
        ) : (
          <span className="font-medium">/</span>
        )}
        <motion.span
          animate={{ opacity: [1, 0, 1] }}
          className="h-3 w-px bg-[var(--puffle-text)]"
          transition={{ duration: 1, repeat: Infinity }}
        />
      </div>
      <Headline id={beat.key} words={beat.words} />
    </Stage>
  );
}

/** Each motion graphic a tip can open with, by the name a step gives it. */
const MOTIONS: Record<ProductTourAnimation, ComponentType<{ className?: string }>> = {
  welcome: PuffleMotion,
  // Experiments, see story-kit.tsx.
  "welcome-story": WelcomeStoryMotion,
  "agents-story": AgentsStoryMotion,
  "computer-story": ComputerStoryMotion,
  "plugins-story": PluginsStoryMotion,
  "skills-story": SkillsStoryMotion,
  computer: ComputerMotion,
  skills: SkillsMotion
};

/** The motion graphic a tip opens with, or nothing for a tip without one. */
export function TipMotion({ animation, className }: { animation: ProductTourAnimation | undefined; className?: string }) {
  if (animation === undefined) return null;
  const Motion = MOTIONS[animation];
  return <Motion className={className} />;
}
