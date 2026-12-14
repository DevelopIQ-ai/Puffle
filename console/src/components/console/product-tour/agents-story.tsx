"use client";

import { PuffleMark } from "@/components/puffle-mark";
import {
  ArrowRightIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  LoaderIcon,
  PlusIcon
} from "@/components/ui/icons";

import {
  CONSOLE,
  Lit,
  NightLines,
  PageShot,
  PuffleOutline,
  StoryMotion,
  YouCursor,
  along,
  clickAt,
  defineStory,
  easeInOutCubic,
  flat,
  mix,
  mixColour,
  project,
  riseFlat,
  settle,
  type Camera,
  type SceneProps
} from "./story-kit";

/**
 * ============================================================================
 * EXPERIMENT: the Agents tip's story, on a loop.
 * ============================================================================
 * An agent is made from a chat. The New agent page's composer, alone: the
 * camera comes right in on it and rides along the line as the request is
 * typed, crosses to send, and the cursor clicks it. Then Puffle works through
 * setting the agent up, a step at a time, and replies with the agent, Active.
 * It ends on the deep blue panel: Agents handle the repeat work.
 *
 * Shown flat, straight on, as the Skills story is. Drawn with the story kit
 * (`story-kit.tsx`); this file only writes the scenes. The page is drawn after
 * the console's own pieces: the New agent page's composer, the turn's work
 * details, and the `AgentCreationReceiptCard` in the reply, in their light
 * colours, since a story keeps its own colours in both themes.
 *
 * It plays only through the Agents tip's `animation: "agents-story"` in
 * `lib/product-tour-steps.ts`.
 * ============================================================================
 */

/** The Agents tip's story, scene by scene, and how long each plays, in ms. */
export const AGENTS_STORY = defineStory(
  [
    { id: "ask", label: "New agent, from a chat", ms: 8_900, View: AskScene },
    { id: "line", label: "The line", ms: 2_000, View: LineScene }
  ],
  { lightRisesWith: "line" }
);

/** The Agents tip's story, played on a loop. */
export function AgentsStoryMotion({ className }: { className?: string }) {
  return <StoryMotion className={className} story={AGENTS_STORY} />;
}

/** What is asked for, and the agent Puffle sets up from it. */
const REQUEST = "Every weekday at 8 AM, brief me on today's meetings.";
const AGENT = {
  name: "Morning meeting brief",
  details: [
    { label: "Runs", value: "Weekdays at 8:00 AM" },
    { label: "Uses", value: "Google Calendar" },
    { label: "Sends to", value: "This chat" }
  ]
} as const;
/** What Puffle does to set it up, a step at a time: what it says while working on each, and once done. */
const STEPS: readonly { doing: string; done: string }[] = [
  { doing: "Checking Google Calendar", done: "Checked Google Calendar" },
  { doing: "Setting the schedule", done: "Set the schedule" },
  { doing: "Writing its instructions", done: "Wrote its instructions" }
];
/** How tall the steps stand while the work details are open. */
const STEPS_HEIGHT = 78;

const PAGE = { width: 560, height: 440 } as const;
/** The composer where the page opens, and where it sits once the chat has started. */
const COMPOSER = { left: 60, width: 440, height: 72, openTop: 170, chatTop: 352 } as const;
/** Where the typed line starts and sits, and the send button's centre, while the composer is open. */
const LINE = { left: COMPOSER.left + 14, y: COMPOSER.openTop + 10 + 11 } as const;
const SEND = { x: COMPOSER.left + COMPOSER.width - 22, y: COMPOSER.openTop + COMPOSER.height - 20 } as const;
const COLUMN = { left: 70, right: 70 } as const;

/** What happens, in ms into the scene. */
const ASK = {
  focus: 700,
  zoom: 850,
  type: 1_250,
  typed: 4_050,
  toSend: 4_250,
  cursor: 4_350,
  send: 5_050,
  sent: 5_250,
  working: 5_750,
  step: 6_050,
  stepEvery: 420,
  worked: 7_450,
  receipt: 7_600,
  lines: 7_850
} as const;

/** How close the camera comes while the request is typed: the line fills the frame, as in a close-up. */
const CLOSE = 1.8;
/** How far right of the caret the camera looks, so the caret sits just past the middle with the words behind it. */
const LEAD = -24;

/**
 * The camera: set back on the composer as the page rises; then right in on
 * the line, riding along with the caret as the request is typed; across to
 * the send button for the click; back out to the chat once it is sent; and
 * down with the reply as its card comes in.
 */
function cameraAt(t: number): Camera {
  const open = flat(PAGE.width / 2, COMPOSER.openTop + COMPOSER.height / 2, 0.55);
  const typing = flat(caretX(t) - LEAD, LINE.y, CLOSE);
  const atSend = flat(SEND.x - 10, SEND.y, CLOSE);
  if (t < ASK.toSend) return between(open, typing, along(t, ASK.zoom, 750, easeInOutCubic));
  if (t < ASK.sent) return between(flat(caretX(ASK.typed) - LEAD, LINE.y, CLOSE), atSend, along(t, ASK.toSend, 650, easeInOutCubic));
  const chat = flat(PAGE.width / 2, 150, 0.5);
  if (t < ASK.worked) return between(atSend, chat, along(t, ASK.sent, 700, easeInOutCubic));
  return between(chat, flat(PAGE.width / 2, 222, 0.5), along(t, ASK.worked, 750, easeInOutCubic));
}

/** A camera `progress` of the way from `from` to `to`. */
function between(from: Camera, to: Camera, progress: number): Camera {
  return flat(mix(from.focusX, to.focusX, progress), mix(from.focusY, to.focusY, progress), mix(from.scale, to.scale, progress));
}

/**
 * How far along the line the request is typed at `t`, in px: one steady
 * sweep at an even pace, so the words flow in without bursts or pauses.
 */
function typedWidth(t: number): number {
  return (textWidth(REQUEST) + 2) * along(t, ASK.type, ASK.typed - ASK.type);
}

/** Where the caret is on the page at `t`, which the camera rides along with. */
function caretX(t: number): number {
  return LINE.left + typedWidth(t);
}

/** How soft the edge the words come in behind is, in px. */
const TYPING_EDGE = 6;

/** The console's body text, which the composer types in. */
const BODY_FONT = "400 13px Inter, -apple-system, system-ui, sans-serif";
const BODY_TRACKING = -0.13;
let measure: CanvasRenderingContext2D | null | undefined;
const widths = new Map<string, number>();

/** How wide `text` sets in the composer, in px, measured once and kept. */
function textWidth(text: string): number {
  const known = widths.get(text);
  if (known !== undefined) return known;
  if (measure === undefined) measure = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  if (measure === null) return text.length * 6.5;
  measure.font = BODY_FONT;
  const width = measure.measureText(text).width + BODY_TRACKING * text.length;
  widths.set(text, width);
  return width;
}

/**
 * The New agent page's composer, alone. The camera comes right in on it as
 * the request is typed and follows the words, crosses to send for the click,
 * then the chat starts and Puffle works through setting the agent up and
 * replies with it.
 */
function AskScene({ t }: SceneProps) {
  const camera = cameraAt(t);
  const [cursorX, cursorY] = project(camera, SEND.x, SEND.y, 0, riseFlat(t));
  const arrive = along(t, ASK.cursor, 650, easeInOutCubic);
  return (
    <>
      <PageShot camera={camera} height={PAGE.height} t={t} width={PAGE.width}>
        <Conversation t={t} />
        <Composer t={t} />
      </PageShot>
      {/* In from the lower right onto send, pressed, and gone as the chat starts. */}
      <YouCursor
        press={clickAt(t, ASK.send)}
        shown={along(t, ASK.cursor, 200) * (1 - along(t, ASK.sent + 50, 250))}
        x={mix(cursorX + 70, cursorX + 4, arrive)}
        y={mix(cursorY + 60, cursorY + 6, arrive)}
      />
    </>
  );
}

/** How far the page has gone from its opening to the chat, once the request is sent. */
function started(t: number): number {
  return along(t, ASK.sent, 450, easeInOutCubic);
}

/** The composer: its placeholder, the request typed in on one line, its send button pressed, then down at the foot of the chat. */
function Composer({ t }: { t: number }) {
  const typing = t >= ASK.type && t < ASK.sent;
  const swept = typedWidth(t);
  const press = clickAt(t, ASK.send);
  const ready = typing ? 1 : 0;
  return (
    <div
      className="absolute flex flex-col"
      style={{
        left: COMPOSER.left,
        top: mix(COMPOSER.openTop, COMPOSER.chatTop, started(t)),
        width: COMPOSER.width,
        height: COMPOSER.height,
        padding: "10px 10px 8px",
        borderRadius: 12,
        border: `1px solid ${mixColour(CONSOLE.border, CONSOLE.borderStrong, along(t, ASK.focus, 200) * (1 - started(t)))}`,
        backgroundColor: CONSOLE.surface,
        ...settle(t, 80)
      }}
    >
      {/* One line, which the camera rides along as it is typed: the words come
          in behind the caret as it sweeps along at an even pace. */}
      <div className="text-body relative whitespace-nowrap" style={{ height: 22, padding: "0 4px" }}>
        {typing ? (
          <span style={{ color: CONSOLE.text, maskImage: `linear-gradient(to right, #000 ${swept - TYPING_EDGE}px, transparent ${swept}px)` }}>{REQUEST}</span>
        ) : t < ASK.type ? (
          <span style={{ color: CONSOLE.muted }}>Help me create an agent that...</span>
        ) : null}
        {t >= ASK.focus && t < ASK.sent && <TypingCaret left={4 + (typing ? swept : 0)} solid={typing && t < ASK.typed} t={t} />}
      </div>
      <div className="mt-auto flex items-center justify-between" style={{ height: 24 }}>
        <PlusIcon style={{ width: 14, height: 14, marginLeft: 4, color: CONSOLE.muted }} />
        <span className="text-caption flex items-center" style={{ gap: 10, color: CONSOLE.muted }}>
          model
          <span
            className="grid place-items-center rounded-full"
            style={{
              width: 24,
              height: 24,
              color: ready ? "#ffffff" : CONSOLE.muted,
              backgroundColor: ready ? mixColour(CONSOLE.fill, CONSOLE.fillPressed, Math.max(0, press)) : "transparent",
              transform: `scale(${1 - 0.14 * press})`
            }}
          >
            <ArrowUpIcon style={{ width: 14, height: 14 }} />
          </span>
        </span>
      </div>
    </div>
  );
}

/** The caret: steady while the words come in, blinking while it waits. */
function TypingCaret({ t, left, solid }: { t: number; left: number; solid: boolean }) {
  if (!solid && (t - ASK.focus) % 1_000 >= 530) return null;
  return <span className="absolute" style={{ left, top: 2, width: 1, height: 16, backgroundColor: CONSOLE.text }} />;
}

/** The request sent, Puffle working through setting the agent up, and its reply: the agent, Active. */
function Conversation({ t }: { t: number }) {
  if (t < ASK.sent) return null;
  const worked = along(t, ASK.worked, 200);
  return (
    <div className="absolute" style={{ left: COLUMN.left, right: COLUMN.right, top: 30 }}>
      <div className="flex justify-end" style={settle(t, ASK.sent)}>
        <span className="text-body" style={{ maxWidth: 320, padding: "10px 14px", borderRadius: 10, backgroundColor: "#f3f4f6", color: CONSOLE.text }}>
          {REQUEST}
        </span>
      </div>
      {t >= ASK.working && (
        <div className="flex" style={{ marginTop: 18, gap: 8, ...settle(t, ASK.working) }}>
          <PuffleMark style={{ width: 16, height: 16, objectFit: "contain", marginTop: 2, flexShrink: 0 }} />
          <div className="min-w-0 flex-1">
            {/* The turn's work details, open while it works: working, then how long it took. */}
            <div className="text-body grid" style={{ color: CONSOLE.muted }}>
              <span className="flex items-center" style={{ gridArea: "1 / 1", gap: 6, opacity: 1 - worked }}>
                <ChevronDownIcon style={{ width: 16, height: 16 }} /> Working…
              </span>
              <span className="flex items-center" style={{ gridArea: "1 / 1", gap: 6, opacity: worked }}>
                <ChevronRightIcon style={{ width: 16, height: 16 }} /> Worked for 14s
              </span>
            </div>
            {/* Open while it works, folded away once it is done, as the work details are. */}
            <div className="overflow-hidden" style={{ height: STEPS_HEIGHT * (1 - folded(t)), opacity: 1 - folded(t) }}>
              <div className="flex flex-col" style={{ marginTop: 6, marginLeft: 6, paddingLeft: 14, gap: 6, borderLeft: `1px solid ${CONSOLE.border}` }}>
                {STEPS.map((step, index) => <Step index={index} key={step.done} step={step} t={t} />)}
              </div>
            </div>
            {t >= ASK.receipt && <Receipt t={t} />}
          </div>
        </div>
      )}
    </div>
  );
}

/** How far the work details have folded away, once the work is done. */
function folded(t: number): number {
  return along(t, ASK.worked + 50, 350, easeInOutCubic);
}

/** One step of the work: it comes in working, and is ticked done when the next one starts. */
function Step({ t, index, step }: { t: number; index: number; step: (typeof STEPS)[number] }) {
  const start = ASK.step + ASK.stepEvery * index;
  if (t < start) return null;
  const done = along(t, start + ASK.stepEvery - 60, 160);
  return (
    <div className="text-body flex items-center" style={{ gap: 8, color: CONSOLE.muted, ...settle(t, start) }}>
      <span className="relative grid shrink-0 place-items-center" style={{ width: 14, height: 14 }}>
        <LoaderIcon style={{ gridArea: "1 / 1", width: 14, height: 14, opacity: 1 - done, transform: `rotate(${(t - start) * 0.6}deg)` }} />
        <CircleCheckIcon style={{ gridArea: "1 / 1", width: 14, height: 14, color: "#059669", opacity: done }} />
      </span>
      {done < 0.5 ? step.doing : step.done}
    </div>
  );
}

/** `AgentCreationReceiptCard` for an agent that is running: its name, Active, what it does, and View agent. */
function Receipt({ t }: { t: number }) {
  return (
    <div
      className="flex flex-col"
      style={{ marginTop: 12, gap: 12, padding: 14, borderRadius: 8, border: `1px solid ${CONSOLE.border}`, backgroundColor: "#fafafa", ...settle(t, ASK.receipt) }}
    >
      <div className="flex items-start justify-between" style={{ gap: 12 }}>
        <span className="text-item-title" style={{ color: CONSOLE.text }}>
          {AGENT.name}
        </span>
        <span className="text-body flex items-center" style={{ gap: 6, color: CONSOLE.text, ...settle(t, ASK.receipt + 150) }}>
          <CircleCheckIcon style={{ width: 16, height: 16 }} /> Active
        </span>
      </div>
      <div className="text-body grid" style={{ gridTemplateColumns: "auto minmax(0, 1fr)", columnGap: 16, rowGap: 6 }}>
        {AGENT.details.map((field, index) => (
          <div className="contents" key={field.label}>
            <span style={{ color: CONSOLE.muted, ...settle(t, ASK.lines + 100 * index) }}>{field.label}</span>
            <span style={{ color: CONSOLE.text, ...settle(t, ASK.lines + 100 * index) }}>{field.value}</span>
          </div>
        ))}
      </div>
      <span className="text-action flex items-center" style={{ gap: 4, color: CONSOLE.text, ...settle(t, ASK.lines + 350) }}>
        View agent <ArrowRightIcon style={{ width: 13, height: 13 }} />
      </span>
    </div>
  );
}

// ---- The line, on the deep blue panel -------------------------------------

function LineScene({ t, pitch }: SceneProps) {
  return (
    <NightLines
      // Puffle's outline over the line, in white.
      mark={<PuffleOutline t={t} />}
      lines={[
        <>
          <Lit>Agents</Lit> handle
        </>,
        "the repeat work."
      ]}
      pitch={pitch}
      t={t}
    />
  );
}
