"use client";

import type { CSSProperties, ReactNode } from "react";
import {
  ArrowUpIcon,
  BookIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  PlusIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  XIcon
} from "@/components/ui/icons";

import { PuffleMark } from "@/components/puffle-mark";
import {
  ACCENT_LIGHT,
  CENTRE_X,
  CENTRE_Y,
  CONSOLE,
  Caret,
  Lit,
  NightLines,
  PageShot,
  PrimaryKey,
  StoryMotion,
  YouCursor,
  along,
  cameraThrough,
  clickAt,
  cursorAlong,
  defineStory,
  easeInOutCubic,
  flat,
  mixColour,
  outCubic,
  settle,
  typed,
  type Camera,
  type SceneProps,
  type Stop
} from "./story-kit";

/**
 * ============================================================================
 * EXPERIMENT: the Skills tip's story, on a loop.
 * ============================================================================
 * A skill is made on the Skills page: its name, what it is for, and its steps
 * are typed into Create a skill, Create is pressed, and its card lands on the
 * page. Then a chat rises over it: a slash brings up the skills, a few
 * letters narrow them to the new one, it is picked, the message is sent, and
 * Puffle works on it and replies with the report the skill's steps make. It
 * ends on the deep blue panel: Write the steps once, then just press /, the
 * slash a key that is pressed.
 *
 * Shown flat, straight on, the camera only moving across the page and in and
 * out. Drawn with the story kit (`story-kit.tsx`); this file only writes the
 * scenes. The pages are drawn after the console's own pieces, the Skills page
 * with its `SkillDialog`, and a chat with its composer, `SkillMenu`, and a
 * reply with its work details and actions, in their light colours and the
 * console's own type, since a story keeps its own colours in both themes. To
 * fit a tip, the dialog sits on the page rather than over the whole window.
 *
 * It replaces the Skills tip's graphic (`SkillsMotion` in `motion.tsx`, still
 * there and untouched) only through that tip's `animation: "skills-story"`
 * in `lib/product-tour-steps.ts`. To go back, set those to `"skills"`. To
 * remove the experiment, also delete this file, its entries in `motion.tsx`,
 * and `"skills-story"` from `ProductTourAnimation`.
 * ============================================================================
 */

/** The Skills tip's story, scene by scene, and how long each plays, in ms. */
export const SKILLS_STORY = defineStory(
  [
    // The chat rises over the Skills page as it lifts away, as the Agents
    // story's page does over its work.
    { id: "create", label: "Create a skill", ms: 4_500, View: CreateScene, fadeOut: 650 },
    { id: "use", label: "Use it in a chat", ms: 5_800, View: UseScene, fadeIn: 0 },
    { id: "line", label: "The line", ms: 2_200, View: LineScene }
  ],
  { lightRisesWith: "line" }
);

/** The Skills tip's story, played on a loop. */
export function SkillsStoryMotion({ className }: { className?: string }) {
  return <StoryMotion className={className} story={SKILLS_STORY} />;
}

/** The skill made and then used, as the Create a skill dialog's own example has it. */
const SKILL = {
  name: "weekly-status-report",
  description: "Write the weekly status report.",
  steps: ["1. List this week's wins", "2. Note any blockers", "3. Add next steps"]
} as const;

/** A skill named as a slash command, picked out in the accent as the console's links are. */
function Slash({ name }: { name: string }) {
  return <span style={{ color: CONSOLE.text }}>/{name}</span>;
}

// ---- Scene 1: a skill made on the Skills page ----------------------------------------

const PAGE_1 = { width: 560, height: 400 } as const;
/** The dialog on the page, and its fields: where each sits, in the page's px. */
const DIALOG = { left: 80, top: 40, width: 400 } as const;
const NAME_FIELD = { y: 118 } as const;
const DESCRIPTION_FIELD = { y: 184 } as const;
const STEPS_FIELD = { y: 243 } as const;
const FIELD = { left: DIALOG.left + 18, height: 30 } as const;
/** Create, its top left on the page, and where in it the click lands. */
const CREATE = { left: DIALOG.left + DIALOG.width - 18 - 56, top: 334 } as const;
const CREATE_CLICK = { x: 28, y: 13 } as const;
/** Where the new skill's card lands. */
const CARD = { left: 24, top: 120, width: PAGE_1.width - 48 } as const;

/** What happens on the page, in ms into the scene. */
const MAKE = {
  name: 1_150,
  description: 1_820,
  steps: 2_370,
  create: 3_480,
  dialogBack: 3_620,
  card: 3_800,
  lift: 4_170
} as const;
/** How long each field takes to type, and each of the steps' lines. */
const NAME_MS = 420;
const DESCRIPTION_MS = 380;
const STEP_MS = 260;

/**
 * The camera: set back on the whole page while it rises, then down the
 * dialog with the typing, the name and description first, then the steps
 * and Create, and back out to the page as the card lands.
 */
const MAKE_CAMERA_AT = [0, 700, 1_200, 2_350, 3_580, 4_150] as const;
// Between its moves the camera holds perfectly still: a slow drift of a pixel
// or two makes the page's words tremble as they snap from pixel to pixel.
const MAKE_CAMERA: readonly Camera[] = [
  flat(280, 200, 0.36),
  flat(280, 200, 0.36),
  flat(280, 160, 0.55),
  flat(300, 290, 0.55),
  flat(300, 290, 0.55),
  flat(280, 165, 0.45)
];

const MAKE_STOPS: readonly Stop[] = [
  { at: 400, ms: 650, x: FIELD.left + 200, y: NAME_FIELD.y + 22 },
  { at: 1_500, ms: 240, x: FIELD.left + 200, y: DESCRIPTION_FIELD.y + 22 },
  { at: 2_050, ms: 240, x: FIELD.left + 250, y: STEPS_FIELD.y + 60 },
  { at: 3_150, ms: 300, x: CREATE.left + CREATE_CLICK.x, y: CREATE.top + CREATE_CLICK.y },
  { at: MAKE.card + 150, ms: 400, x: CARD.left + 330, y: CARD.top + 70 }
];

/**
 * The Skills page, with Create a skill open on it. The name, what it is for
 * and its steps are typed in, Create is pressed, the dialog goes, and the new
 * skill's card lands on the page. Then it all lifts up and away as the chat
 * rises over it.
 */
function CreateScene({ t }: SceneProps) {
  const camera = cameraThrough(t, MAKE_CAMERA_AT, MAKE_CAMERA);
  const [cursorX, cursorY] = cursorAlong(t, MAKE_STOPS, camera);
  const leave = along(t, MAKE.lift, 700, easeInOutCubic);
  const clicks = [MAKE.name - 50, MAKE.description - 50, MAKE.steps - 50, MAKE.create];
  return (
    <div
      className="absolute inset-0"
      style={{ transformOrigin: `${CENTRE_X}px ${CENTRE_Y}px`, transform: `translateY(${-64 * leave}px) scale(${1 - 0.08 * leave})`, opacity: 1 - leave * leave }}
    >
      <PageShot camera={camera} height={PAGE_1.height} t={t} width={PAGE_1.width}>
        <SkillsPage t={t} />
      </PageShot>
      <YouCursor press={Math.max(0, ...clicks.map((at) => clickAt(t, at)))} shown={along(t, 400, 250) * (1 - leave)} x={cursorX} y={cursorY} />
    </div>
  );
}

/** The Skills page: its header, its list, empty until the new skill lands, and the dialog open over it. */
function SkillsPage({ t }: { t: number }) {
  const dim = 1 - along(t, MAKE.dialogBack, 250);
  return (
    <>
      <div className="text-page-title absolute" style={{ left: 24, top: 22, color: CONSOLE.text, ...settle(t, 0) }}>
        Skills
      </div>
      <div className="text-page-subtitle absolute" style={{ left: 24, top: 54, width: 380, color: CONSOLE.muted, ...settle(t, 70) }}>
        Teach Puffle repeatable workflows it should follow for specific kinds of requests.
      </div>
      <span className="absolute" style={{ right: 24, top: 22, ...settle(t, 70) }}>
        <PrimaryKey clickPoint={{ x: 0, y: 0 }} hover={0} press={0} ripple={0}>
          <PlusIcon style={{ width: 12, height: 12 }} /> Add <ChevronDownIcon style={{ width: 12, height: 12, opacity: 0.7 }} />
        </PrimaryKey>
      </span>
      {/* No skills yet, until the new one lands in its place. */}
      {t < MAKE.card + 200 && (
        <div
          className="absolute grid place-items-center content-center"
          style={{ left: CARD.left, top: CARD.top, width: CARD.width, height: 230, gap: 8, borderRadius: 10, border: `1px solid ${CONSOLE.border}`, ...settle(t, 140), opacity: along(t, 140, 380, outCubic) * (1 - along(t, MAKE.dialogBack, 200)) }}
        >
          <span className="grid place-items-center" style={{ width: 48, height: 48, borderRadius: 14, backgroundColor: CONSOLE.text, color: CONSOLE.surface }}>
            <BookIcon style={{ width: 22, height: 22 }} />
          </span>
          <span className="text-item-title" style={{ color: CONSOLE.text }}>
            No skills yet
          </span>
        </div>
      )}
      {t >= MAKE.card && <SkillCard t={t} />}
      {dim > 0 && <div className="absolute" style={{ inset: 0, borderRadius: 14, backgroundColor: `rgba(10, 10, 12, ${0.32 * dim})` }} />}
      <SkillDialog t={t} />
    </>
  );
}

/** The new skill's card, as the page's list draws it, coming up into its place with its shadow settling. */
function SkillCard({ t }: { t: number }) {
  const landed = along(t, MAKE.card, 520, outCubic);
  return (
    <div
      className="absolute flex flex-col"
      style={{
        left: CARD.left,
        top: CARD.top,
        width: CARD.width,
        gap: 10,
        padding: 14,
        borderRadius: 12,
        border: `1px solid ${CONSOLE.border}`,
        backgroundColor: CONSOLE.surface,
        opacity: along(t, MAKE.card, 160),
        boxShadow: `0 ${4 + 14 * (1 - landed)}px ${10 + 16 * (1 - landed)}px -10px rgba(13, 27, 62, ${0.22 * (1 - landed)})`,
        transform: `translateY(${18 * (1 - landed)}px)`
      }}
    >
      <span className="flex items-center" style={{ gap: 9 }}>
        <span className="grid shrink-0 place-items-center" style={{ width: 30, height: 30, borderRadius: 9, border: `1px solid ${CONSOLE.border}`, backgroundColor: "#fafafa", color: CONSOLE.muted }}>
          <BookIcon style={{ width: 15, height: 15 }} />
        </span>
        <span className="text-item-title" style={{ color: CONSOLE.text }}>
          {SKILL.name}
        </span>
      </span>
      <span className="text-body" style={{ color: CONSOLE.muted }}>
        {SKILL.description}
      </span>
    </div>
  );
}

/**
 * `SkillDialog`, Create a skill: the name, what it is for and the steps
 * typed in as the cursor clicks into each, Create pressed like a key, and the
 * dialog going back once it is saved.
 */
function SkillDialog({ t }: { t: number }) {
  // Gone quickly, before the new card comes up where it was.
  const back = along(t, MAKE.dialogBack, 160, outCubic);
  if (back >= 1) return null;
  const steps = SKILL.steps.map((step, index) => typed(t, step, MAKE.steps + STEP_MS * index, STEP_MS));
  const editing = t >= MAKE.steps - 50 && t < MAKE.create - 300;
  const stepLine = Math.min(SKILL.steps.length - 1, Math.max(0, Math.floor((t - MAKE.steps) / STEP_MS)));
  return (
    <div
      className="absolute"
      style={{
        left: DIALOG.left,
        top: DIALOG.top,
        width: DIALOG.width,
        padding: 18,
        borderRadius: 16,
        border: `1px solid ${CONSOLE.borderStrong}`,
        backgroundColor: CONSOLE.surface,
        color: CONSOLE.text,
        boxShadow: "0 30px 60px -24px rgba(13, 27, 62, 0.45)",
        opacity: along(t, 0, 200) * (1 - back),
        transform: `translateY(${18 * back}px) scale(${1 - 0.12 * back})`
      }}
    >
      <div className="flex items-center justify-between" style={{ height: 22 }}>
        <span className="text-section-title">Create a skill</span>
        <XIcon style={{ width: 16, height: 16, color: CONSOLE.muted }} />
      </div>
      <Field label="Skill name" style={{ marginTop: 12 }}>
        {typed(t, SKILL.name, MAKE.name, NAME_MS)}
        {t < MAKE.description - 50 && <Caret from={MAKE.name - 50} t={t} />}
      </Field>
      <Field label="Description" style={{ marginTop: 10 }}>
        {typed(t, SKILL.description, MAKE.description, DESCRIPTION_MS)}
        {t >= MAKE.description - 50 && t < MAKE.steps - 50 && <Caret from={MAKE.description - 50} t={t} />}
      </Field>
      {/* The steps, in the editor under its Add file strip. */}
      <div style={{ marginTop: 10, borderRadius: 8, border: `1px solid ${CONSOLE.border}`, overflow: "hidden" }}>
        <div className="text-chip flex items-center justify-end" style={{ height: 18, padding: "0 10px", gap: 4, borderBottom: `1px solid ${CONSOLE.border}`, backgroundColor: "#f7f7f7", color: CONSOLE.muted }}>
          <PlusIcon style={{ width: 10, height: 10 }} /> Add file
        </div>
        <div className="text-body" style={{ height: 76, padding: "8px 10px", color: CONSOLE.text }}>
          {steps.map((step, index) => (
            <div key={SKILL.steps[index]} style={{ height: 18 }}>
              {step}
              {editing && index === stepLine && <Caret from={MAKE.steps - 50} t={t} />}
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center justify-end" style={{ marginTop: 14, gap: 8 }}>
        <span className="text-action flex items-center" style={{ height: 26, padding: "0 10px", borderRadius: 8, border: `1px solid ${CONSOLE.tray}`, color: CONSOLE.muted }}>
          Cancel
        </span>
        <PrimaryKey clickPoint={CREATE_CLICK} hover={along(t, MAKE.create - 150, 150)} press={clickAt(t, MAKE.create)} ripple={along(t, MAKE.create, 520, outCubic)}>
          Create
        </PrimaryKey>
      </div>
    </div>
  );
}

/** One of the dialog's fields: its label, and the box the words are typed into. */
function Field({ label, style, children }: { label: string; style?: CSSProperties; children: ReactNode }) {
  return (
    <div style={style}>
      <div className="text-item-title" style={{ marginBottom: 6 }}>
        {label}
      </div>
      <div className="text-body flex items-center whitespace-nowrap" style={{ height: FIELD.height, padding: "0 10px", borderRadius: 8, border: `1px solid ${CONSOLE.border}`, backgroundColor: CONSOLE.surface }}>
        {children}
      </div>
    </div>
  );
}

// ---- Scene 2: the skill used in a chat ------------------------------------------------

const PAGE_2 = { width: 520, height: 420 } as const;
const COMPOSER = { left: 30, top: 340, width: PAGE_2.width - 60, height: 58 } as const;
/** The menu above the composer, a row of it, the send button, and the column the conversation is in. */
const MENU = { left: COMPOSER.left + 16, width: COMPOSER.width - 32, bottom: COMPOSER.top - 4 } as const;
const MENU_ROW = 44;
const SEND = { x: COMPOSER.left + COMPOSER.width - 22, y: COMPOSER.top + COMPOSER.height - 18 } as const;
const COLUMN = { left: 40, right: 40 } as const;

/** The org's skills, as the menu lists them; the last one is the one just made. */
const SKILLS: readonly { name: string; description: string }[] = [
  { name: "client-onboarding", description: "Set up a new client, step by step." },
  { name: "quote-follow-up", description: "Follow up on a quote that went quiet." },
  SKILL
];
/** What is typed after the slash to narrow the menu to the new skill, and when each letter goes in. */
const NARROW = "wee";
const NARROW_AT = 1_300;
const NARROW_EVERY = 80;
const NARROWED = NARROW_AT + NARROW_EVERY * (NARROW.length - 1);

/** What happens in the chat, in ms into the scene. */
const USE = {
  focus: 950,
  slash: 1_050,
  pick: 1_850,
  rest: 2_000,
  send: 2_750,
  sent: 2_850,
  working: 3_050,
  reply: 3_500,
  worked: 4_300,
  actions: 4_750
} as const;
const REST = "for this week";
const REST_MS = 380;

/** Puffle's reply: the report the skill's three steps make, a part at a time. */
const REPLY: readonly { heading: string; line: string }[] = [
  { heading: "Wins", line: "Shipped the new onboarding flow." },
  { heading: "Blockers", line: "Waiting on the legal review." },
  { heading: "Next steps", line: "Launch the beta on Monday." }
];
const REPLY_EVERY = 260;

/**
 * The camera: set back on the chat while it rises, down on the composer and
 * its menu for the slash and the skill, then up to the conversation, following
 * the reply down as it comes in, the way a chat scrolls.
 */
const USE_CAMERA_AT = [0, 700, 1_050, 2_800, 3_600, 4_300, 5_800] as const;
const USE_CAMERA: readonly Camera[] = [
  flat(260, 220, 0.42),
  flat(260, 220, 0.42),
  flat(260, 268, 0.5),
  flat(260, 268, 0.5),
  flat(260, 118, 0.55),
  flat(260, 172, 0.55),
  flat(260, 172, 0.55)
];

const USE_STOPS: readonly Stop[] = [
  { at: 400, ms: 520, x: COMPOSER.left + 150, y: COMPOSER.top + 24 },
  { at: 1_500, ms: 280, x: MENU.left + 170, y: MENU.bottom - 26 },
  // Up and out of the way of the message as it is typed.
  { at: 1_950, ms: 420, x: COMPOSER.left + 340, y: COMPOSER.top - 30 },
  { at: 2_450, ms: 260, x: SEND.x, y: SEND.y }
];

/**
 * A chat: a slash brings up the org's skills, a few letters narrow them to
 * the new one, it is picked and the message sent, and Puffle works on it and
 * replies with the report the skill's steps make.
 */
function UseScene({ t }: SceneProps) {
  const camera = cameraThrough(t, USE_CAMERA_AT, USE_CAMERA);
  const [cursorX, cursorY] = cursorAlong(t, USE_STOPS, camera);
  const clicks = [USE.focus, USE.pick, USE.send];
  return (
    <>
      <PageShot camera={camera} height={PAGE_2.height} t={t} width={PAGE_2.width}>
        <Conversation t={t} />
        <Composer t={t} />
        <SkillMenu t={t} />
      </PageShot>
      {/* Once the message is sent the cursor's work is done, and it goes as the chat moves up. */}
      <YouCursor press={Math.max(0, ...clicks.map((at) => clickAt(t, at)))} shown={along(t, 400, 250) * (1 - along(t, USE.sent + 150, 300))} x={cursorX} y={cursorY} />
    </>
  );
}

/** The message sent, then Puffle working on it and its reply, a part at a time, with the reply's actions under it. */
function Conversation({ t }: { t: number }) {
  if (t < USE.sent) return null;
  const worked = along(t, USE.worked, 200);
  return (
    <div className="absolute" style={{ left: COLUMN.left, right: COLUMN.right, top: 26 }}>
      <div className="flex justify-end" style={settle(t, USE.sent)}>
        <span className="text-body" style={{ padding: "10px 14px", borderRadius: 10, backgroundColor: "#f3f4f6", color: CONSOLE.text }}>
          <Slash name={SKILL.name} /> {REST}
        </span>
      </div>
      {t >= USE.working && (
        <div className="flex" style={{ marginTop: 22, gap: 8, ...settle(t, USE.working) }}>
          <PuffleMark style={{ width: 16, height: 16, marginTop: 2, flexShrink: 0, color: CONSOLE.muted }} />
          <div className="min-w-0 flex-1">
            {/* The turn's work details, closed: working, then how long it took. */}
            <div className="text-body grid" style={{ color: CONSOLE.muted }}>
              <span className="flex items-center" style={{ gridArea: "1 / 1", gap: 6, opacity: 1 - worked }}>
                <ChevronRightIcon style={{ width: 16, height: 16 }} /> Working…
              </span>
              <span className="flex items-center" style={{ gridArea: "1 / 1", gap: 6, opacity: worked }}>
                <ChevronRightIcon style={{ width: 16, height: 16 }} /> Worked for 9s
              </span>
            </div>
            {t >= USE.reply && (
              <div className="text-item-title" style={{ marginTop: 10, color: CONSOLE.text, ...settle(t, USE.reply) }}>
                Weekly status report
              </div>
            )}
            {REPLY.map((part, index) => {
              const at = USE.reply + REPLY_EVERY * (index + 1);
              if (t < at) return null;
              return (
                <div key={part.heading} style={{ marginTop: 8, ...settle(t, at) }}>
                  <div className="text-body" style={{ color: CONSOLE.text, fontWeight: 600 }}>
                    {part.heading}
                  </div>
                  <div className="text-body" style={{ color: CONSOLE.text }}>
                    • {part.line}
                  </div>
                </div>
              );
            })}
            {t >= USE.actions && (
              <div className="flex items-center" style={{ marginTop: 10, gap: 14, color: CONSOLE.muted, ...settle(t, USE.actions) }}>
                <CopyIcon style={{ width: 15, height: 15 }} />
                <ThumbsUpIcon style={{ width: 15, height: 15 }} />
                <ThumbsDownIcon style={{ width: 15, height: 15 }} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** What the composer holds at `t`: nothing, the slash and the letters after it, then the picked skill and the rest of the message. */
function draftAt(t: number): ReactNode {
  if (t >= USE.sent || t < USE.slash) return null;
  // One inline run, so the space after the skill survives the row being a flex box.
  if (t >= USE.pick + 50) {
    return (
      <span>
        <Slash name={SKILL.name} /> {typed(t, REST, USE.rest, REST_MS)}
      </span>
    );
  }
  const letters = NARROW.slice(0, Math.max(0, Math.floor((t - NARROW_AT) / NARROW_EVERY) + 1));
  return `/${letters}`;
}

/** The composer: its placeholder until the slash, then what is typed, and its send button. */
function Composer({ t }: { t: number }) {
  const draft = draftAt(t);
  const press = clickAt(t, USE.send);
  return (
    <div
      className="absolute"
      style={{
        left: COMPOSER.left,
        top: COMPOSER.top,
        width: COMPOSER.width,
        height: COMPOSER.height,
        padding: "4px 6px 6px",
        borderRadius: 12,
        backgroundColor: CONSOLE.surface,
        boxShadow: "0 1px 3px rgba(13, 27, 62, 0.1), 0 0 0 1px rgba(13, 27, 62, 0.04)",
        ...settle(t, 100)
      }}
    >
      <div className="text-body flex items-center whitespace-nowrap" style={{ height: 22, padding: "0 10px", color: CONSOLE.text }}>
        {draft ?? <span style={{ color: CONSOLE.muted }}>Do anything, or type / for skills</span>}
        {t >= USE.focus && t < USE.sent && <Caret from={USE.focus} t={t} />}
      </div>
      <div className="flex items-center justify-between" style={{ height: 24, padding: "0 2px" }}>
        <span className="grid place-items-center rounded-full" style={{ width: 24, height: 24, color: CONSOLE.muted }}>
          <PlusIcon style={{ width: 14, height: 14 }} />
        </span>
        <span
          className="grid place-items-center rounded-full text-white"
          style={{ width: 24, height: 24, backgroundColor: mixColour(CONSOLE.fill, CONSOLE.fillPressed, Math.max(0, press)), transform: `scale(${1 - 0.12 * press})` }}
        >
          <ArrowUpIcon style={{ width: 14, height: 14 }} />
        </span>
      </div>
    </div>
  );
}

/**
 * `SkillMenu`, opening above the composer at the slash with every skill in
 * it, narrowing to the new one as letters are typed, its row lit as the
 * first match, until it is picked.
 */
function SkillMenu({ t }: { t: number }) {
  const opened = along(t, USE.slash + 50, 200, outCubic);
  const closed = along(t, USE.pick, 120, outCubic);
  const shown = along(t, USE.slash + 50, 120) * (1 - closed);
  if (shown <= 0) return null;
  const narrowed = along(t, NARROWED, 220, easeInOutCubic);
  return (
    <div
      className="absolute overflow-hidden"
      style={{
        left: MENU.left,
        width: MENU.width,
        bottom: PAGE_2.height - MENU.bottom,
        borderRadius: 7,
        border: `1px solid ${CONSOLE.border}`,
        backgroundColor: CONSOLE.surface,
        boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
        opacity: shown,
        transformOrigin: "50% 100%",
        transform: `translateY(${6 * (1 - opened)}px) scale(${0.97 + 0.03 * opened})`
      }}
    >
      <div className="text-caption flex items-center" style={{ height: 32, padding: "0 12px", borderBottom: `1px solid ${CONSOLE.border}`, color: CONSOLE.muted }}>
        Commands and skills
        <span className="ml-auto">{t >= NARROWED ? 1 : SKILLS.length}</span>
      </div>
      <div style={{ padding: "4px 0" }}>
        <div className="text-chip" style={{ padding: "4px 12px", color: CONSOLE.muted }}>
          Skills
        </div>
        {SKILLS.map((skill, index) => {
          const kept = skill === SKILL;
          // The first match is lit: the first skill until the letters leave only the new one.
          const lit = kept ? narrowed : index === 0 ? 1 - narrowed : 0;
          return (
            <div
              className="flex items-start overflow-hidden"
              key={skill.name}
              style={{
                height: kept ? MENU_ROW : MENU_ROW * (1 - narrowed),
                gap: 8,
                padding: kept ? "6px 12px" : `${6 * (1 - narrowed)}px 12px`,
                opacity: kept ? 1 : 1 - narrowed,
                backgroundColor: `rgba(64, 64, 64, ${0.12 * lit})`
              }}
            >
              <BookIcon style={{ width: 14, height: 14, marginTop: 2, flexShrink: 0, color: CONSOLE.muted }} />
              <span className="min-w-0">
                <span className="text-caption block truncate" style={{ color: CONSOLE.text }}>
                  /{skill.name}
                </span>
                <span className="text-caption block truncate" style={{ color: CONSOLE.muted }}>
                  {skill.description}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- Scene 3: the line, on the deep blue panel -------------------------------------

/** When the slash key in the line is pressed, once both lines are up. */
const KEY_PRESS = 1_150;

function LineScene({ t, pitch }: SceneProps) {
  return (
    <NightLines
      lines={[
        <>
          Write the steps <Lit>once</Lit>,
        </>,
        <>
          then just press <SlashKey glow={along(t, KEY_PRESS, 600, outCubic)} press={clickAt(t, KEY_PRESS)} />
        </>
      ]}
      pitch={pitch}
      t={t}
    />
  );
}

/**
 * The slash as a key on a keyboard, in the line: raised on its edge, pressed
 * down onto it, and glowing in the accent once it is, the way a skill is
 * started.
 */
function SlashKey({ press, glow }: { press: number; glow: number }) {
  const edge = 3 * (1 - Math.max(0, press));
  return (
    <span
      className="relative inline-grid place-items-center align-middle"
      style={{
        minWidth: 28,
        height: 26,
        marginLeft: 4,
        padding: "0 8px",
        borderRadius: 7,
        border: "1px solid rgba(255, 255, 255, 0.35)",
        backgroundColor: `rgba(255, 255, 255, ${0.1 + 0.08 * glow})`,
        color: mixColour("#ffffff", ACCENT_LIGHT, glow),
        fontSize: 17,
        lineHeight: "24px",
        transform: `translateY(${1 - edge}px)`,
        boxShadow: `0 ${edge}px 0 rgba(255, 255, 255, 0.28), 0 0 ${16 * glow}px rgba(122, 162, 255, ${0.55 * glow})`
      }}
    >
      /
    </span>
  );
}
