"use client";

import type { ComponentType, CSSProperties, ReactNode, SVGProps } from "react";
import { ChevronDownIcon, LoaderIcon, SearchIcon, XIcon } from "@/components/ui/icons";

import { GithubMark, GmailMark, LinearMark, NotionMark, SlackMark, StripeMark } from "../brand-icons";
import {
  ACCENT,
  CENTRE_X,
  CENTRE_Y,
  CONSOLE,
  INK,
  Lit,
  NightLines,
  PAGE_SHELL,
  PageInSpace,
  StoryMotion,
  TILE,
  TILE_BORDER,
  TILE_SHADOW,
  YouCursor,
  along,
  cameraTransform,
  centredAt,
  clamp01,
  clickAt,
  dealt,
  defineStory,
  easeInOutCubic,
  keyframes,
  mix,
  mixColour,
  outBack,
  outCubic,
  poppingLine,
  project,
  riseAt,
  settle,
  type Camera,
  type SceneProps
} from "./story-kit";

/**
 * ============================================================================
 * EXPERIMENT: the Plugins tip's story, on a loop.
 * ============================================================================
 * Use Puffle where your company works: the line comes up, and the apps a
 * company works in, Gmail, Slack, Linear and the rest, under it. Then the
 * Plugins page as it looks in the console rises over them: Linear's Connect
 * is opened, Connect for me is chosen, the secure connection is made, and
 * Linear moves up into Connected, with Manage and the person who connected
 * it. It ends on the deep blue panel, on the line: Plugins let Puffle work in
 * your apps.
 *
 * Drawn with the story kit (`story-kit.tsx`); this file only writes the
 * scenes. The page is drawn after the console's own pieces, `PaneHeader`,
 * `SearchBar`, `FilterTabs`, `CardGroup`, `AppCard`, `CardConnectButton` and
 * its menu, and the connecting view of the plugin modal, in their light
 * colours and the console's own type, since a story keeps its own colours in
 * both themes. To fit a tip, it is trimmed and laid out as the page is at a
 * narrower window, two cards to a row, and time is cut: the real Connect for
 * me opens the app's own page and a sign-in tab before Linear shows as
 * connected.
 *
 * It gives the Plugins tip a graphic only through that tip's
 * `animation: "plugins-story"` in `lib/product-tour-steps.ts`. To remove the
 * experiment, delete that line, this file, its entries in `motion.tsx`, and
 * `"plugins-story"` from `ProductTourAnimation`.
 * ============================================================================
 */

/** The Plugins tip's story, scene by scene, and how long each plays, in ms. */
export const PLUGINS_STORY = defineStory(
  [
    // The page rises over the apps as they lift away, as the Agents story's
    // page does over its work.
    { id: "apps", label: "Where you work", ms: 2_000, View: AppsScene, fadeOut: 650 },
    { id: "page", label: "The Plugins page", ms: 5_800, View: PageScene, fadeIn: 0 },
    { id: "line", label: "The line", ms: 2_000, View: LineScene }
  ],
  { lightRisesWith: "line" }
);

/** The Plugins tip's story, played on a loop. */
export function PluginsStoryMotion({ className }: { className?: string }) {
  return <StoryMotion className={className} story={PLUGINS_STORY} />;
}

type Mark = ComponentType<SVGProps<SVGSVGElement>>;

/** A spinner's turn, in degrees a ms: once a second, as `animate-spin` turns. */
const SPIN = 0.36;

// ---- Scene 1: where your company works --------------------------------------------

/** The apps a company works in, as their tiles on the Plugins page show them. */
const COMPANY_APPS: readonly { name: string; Mark: Mark; colour?: string }[] = [
  { name: "Gmail", Mark: GmailMark },
  { name: "Slack", Mark: SlackMark },
  { name: "Linear", Mark: LinearMark },
  { name: "Notion", Mark: NotionMark, colour: "#18181b" },
  { name: "GitHub", Mark: GithubMark, colour: "#18181b" },
  { name: "Stripe", Mark: StripeMark }
];
/** The two lines, when each pops in, and where they sit. */
const TITLE = [
  { words: "Use Puffle where", at: 60, y: 30 },
  { words: "your company works", at: 260, y: 51 }
] as const;
/** An app every `APP_EVERY` ms once the title is up, each taking `APP_ARRIVE_MS` to come up into its place in the row. */
const APP_FIRST = 560;
const APP_EVERY = 80;
const APP_ARRIVE_MS = 380;
const APP_TILE = 30;
const APP_GAP = 10;
const APP_Y = 96;
/** When the apps have all landed, and when the scene lifts away a beat later as the page rises over it. */
const APPS_LANDED = APP_FIRST + (COMPANY_APPS.length - 1) * APP_EVERY + APP_ARRIVE_MS;
const LIFT = APPS_LANDED + 480;

/**
 * Where your company works: the line pops in, a few words at a time as the
 * welcome story's do, and the apps a company works in come up under it, one
 * after another. Then it all lifts up and away, fading, as the page rises in
 * over it.
 */
function AppsScene({ t }: SceneProps) {
  const leave = along(t, LIFT, 700, easeInOutCubic);
  const rowLeft = CENTRE_X - (COMPANY_APPS.length * APP_TILE + (COMPANY_APPS.length - 1) * APP_GAP) / 2;
  return (
    <div
      className="absolute inset-0"
      style={{ transformOrigin: `${CENTRE_X}px ${CENTRE_Y}px`, transform: `translateY(${-64 * leave}px) scale(${1 - 0.08 * leave})`, opacity: 1 - leave * leave }}
    >
      {TITLE.map((line, index) => (
        <p
          className="absolute inset-x-0 whitespace-nowrap text-center font-semibold"
          key={line.words}
          style={{ top: line.y - 11, fontSize: 17, lineHeight: "22px", letterSpacing: "-0.02em", color: index === TITLE.length - 1 ? ACCENT : INK, ...poppingLine(t, line.at, null, 10) }}
        >
          {line.words}
        </p>
      ))}
      {COMPANY_APPS.map((app, index) => {
        const start = APP_FIRST + index * APP_EVERY;
        if (t < start) return null;
        // One soft curve, no bounce: six come in a row.
        const arrive = along(t, start, APP_ARRIVE_MS, outCubic);
        return (
          <span
            className="absolute flex items-center justify-center"
            key={app.name}
            style={{
              left: rowLeft + index * (APP_TILE + APP_GAP),
              top: APP_Y - APP_TILE / 2,
              width: APP_TILE,
              height: APP_TILE,
              borderRadius: 9,
              border: `1px solid ${TILE_BORDER}`,
              backgroundColor: TILE,
              boxShadow: TILE_SHADOW,
              color: app.colour,
              opacity: along(t, start, 160),
              transform: `translateY(${14 * (1 - arrive)}px) scale(${mix(0.9, 1, arrive)})`
            }}
          >
            <app.Mark style={{ width: 18, height: 18 }} />
          </span>
        );
      })}
    </div>
  );
}

// ---- Scene 2: the Plugins page, and Linear connected -------------------------------
// The page is a real thing in space, as the Agents story's is: it rises in
// tipped back, its cards dealt in, and the camera glides to Linear. Its
// Connect opens the menu, Connect for me brings up the secure connection,
// Linear's pill turns to Manage, and Linear moves up into Connected, the
// camera going with it.

/** The page is drawn at the console's own size, then placed in space. */
const PAGE_W = 600;
const PAGE_H = 720;
const CARD_W = 267;
const CARD_H = 128;
/** A `CardGroup` tray: where the first one sits, its inset, the room its title takes, and the gap between cards and between trays. */
const GROUP = { left: 16, top: 158, inset: 11, head: 45, gap: 12 } as const;
/** How tall a tray is with `rows` rows of cards. */
const trayHeight = (rows: number) => GROUP.head + rows * CARD_H + (rows - 1) * GROUP.gap + GROUP.inset;
/** The two columns and rows a tray's cards sit in. */
const COLUMN = [GROUP.left + GROUP.inset, GROUP.left + GROUP.inset + CARD_W + GROUP.gap] as const;
const ROW = [GROUP.top + GROUP.head, GROUP.top + GROUP.head + CARD_H + GROUP.gap] as const;
/** How far Suggested moves down when Connected opens above it, with one row in it. */
const DOCK_DROP = trayHeight(1) + GROUP.gap;
/** How far each layer stands off the page, toward the camera, so they sort as it turns. */
const Z = { connected: 0.5, suggested: 1, card: 2, dim: 2.5, menu: 20, flight: 24 } as const;

const APPS: readonly { name: string; description: string; Mark: Mark; colour?: string }[] = [
  { name: "GitHub", description: "Work with repositories, issues, pull requests and actions.", Mark: GithubMark, colour: "#18181b" },
  { name: "Linear", description: "Create and update issues, track cycles and roadmap tasks.", Mark: LinearMark },
  { name: "Slack", description: "Search Slack history from Puffle chat.", Mark: SlackMark },
  { name: "Gmail", description: "Read, search, and draft email messages and manage threads.", Mark: GmailMark }
];
/** Linear's slot in `APPS`: the app the cursor connects. */
const LINEAR = 1;

/** Linear's Connect pill, its right and bottom edges on the page, and the menu that opens 4 px under it, right-aligned. */
const LINEAR_PILL = { right: COLUMN[1] + CARD_W - 15, bottom: ROW[0] + 15 + 34 } as const;
const MENU = { right: PAGE_W - LINEAR_PILL.right, top: LINEAR_PILL.bottom + 4 } as const;
/**
 * Where the cursor's tip clicks: just under the middle of the pill's chevron,
 * in the menu's row clear of its words, and on Linear once it is connected.
 */
const CHEVRON_POINT = { x: LINEAR_PILL.right - 17, y: LINEAR_PILL.bottom - 12 } as const;
const CHOICE_POINT = { x: LINEAR_PILL.right - 34, y: MENU.top + 31 } as const;
const DOCKED_POINT = { x: COLUMN[0] + CARD_W - 64, y: ROW[0] + CARD_H - 21 } as const;

/** When, into the scene, each card is dealt, how far apart, and how long each takes to land. */
const DEAL_FIRST = 300;
const DEAL_EVERY = 90;
const DEAL_MS = 520;

/** What happens on the page, in ms into the scene. */
const AT = {
  cursorIn: 550,
  cardHover: 1_250,
  pillHover: 1_550,
  open: 1_950,
  toRow: 2_200,
  choose: 2_750,
  dim: 2_880,
  modal: 2_900,
  modalBack: 3_850,
  manage: 3_950,
  dock: 4_250,
  avatar: 4_880,
  toDocked: 5_050,
  dockedHover: 5_300
} as const;
const DOCK_MS = 750;

/**
 * The camera: set back on the whole page while it rises and is dealt,
 * gliding to Linear's card and its menu, creeping while it connects, then
 * gliding with Linear, on the same curve, up into Connected.
 */
const CAMERA_AT = [0, 650, 1_800, AT.dock, AT.dock + DOCK_MS, 5_800] as const;
const CAMERA = {
  focusX: [282, 284, 444, 424, 196, 194],
  focusY: [130, 132, 256, 256, 256, 258],
  scale: [0.44, 0.445, 0.68, 0.7, 0.62, 0.63],
  turnX: [12, 12, 10, 10, 9, 9],
  turnY: [16, 15.5, 12, 11.5, 11, 10.5],
  tilt: [-2, -2, -1.8, -1.7, -1.5, -1.5]
} as const satisfies Record<keyof Camera, readonly number[]>;

function cameraAt(t: number): Camera {
  const at = (values: readonly number[]) => keyframes(t, CAMERA_AT, values, easeInOutCubic);
  return { focusX: at(CAMERA.focusX), focusY: at(CAMERA.focusY), scale: at(CAMERA.scale), turnX: at(CAMERA.turnX), turnY: at(CAMERA.turnY), tilt: at(CAMERA.tilt) };
}

/**
 * Where the cursor is at `t`: riding in from the lower left on a gentle arc
 * to Linear's Connect, down into its menu, holding still while the page does
 * the work, then over to Linear, now connected. It aims through the camera,
 * at points on the page.
 */
function cursorAt(t: number): readonly [x: number, y: number] {
  if (t < AT.choose) {
    const rise = riseAt(t);
    const camera = cameraAt(t);
    const [pillX, pillY] = project(camera, CHEVRON_POINT.x, CHEVRON_POINT.y, Z.card, rise);
    const [rowX, rowY] = project(camera, CHOICE_POINT.x, CHOICE_POINT.y, Z.menu, rise);
    const toPill = along(t, AT.cursorIn, 1_250, easeInOutCubic);
    const toRow = along(t, AT.toRow, 400, outCubic);
    return [mix(mix(-10, pillX, toPill), rowX, toRow), mix(mix(150, pillY, toPill) - 12 * Math.sin(Math.PI * toPill), rowY, toRow)];
  }
  const [heldX, heldY] = project(cameraAt(AT.choose), CHOICE_POINT.x, CHOICE_POINT.y, Z.menu);
  const [cardX, cardY] = project(cameraAt(t), DOCKED_POINT.x, DOCKED_POINT.y, Z.card);
  const toCard = along(t, AT.toDocked, 450, outCubic);
  return [mix(heldX, cardX, toCard), mix(heldY, cardY, toCard)];
}

/**
 * The Plugins page in space. It rises in and its cards are dealt, the camera
 * glides to Linear, the cursor opens its menu and chooses Connect for me, the
 * connection is made, Linear moves up into Connected, and the cursor comes to
 * rest on it.
 */
function PageScene({ t }: SceneProps) {
  const [cursorX, cursorY] = cursorAt(t);
  return (
    <>
      <PageInSpace>
        <div
          className="absolute left-0 top-0"
          style={{ width: PAGE_W, height: PAGE_H, transformOrigin: "0 0", transformStyle: "preserve-3d", transform: cameraTransform(cameraAt(t), riseAt(t)) }}
        >
          <PluginsPage t={t} />
        </div>
      </PageInSpace>
      <ConnectingModal t={t} />
      <YouCursor press={Math.max(0, clickAt(t, AT.open)) + Math.max(0, clickAt(t, AT.choose))} shown={along(t, AT.cursorIn, 250)} x={cursorX} y={cursorY} />
    </>
  );
}

/**
 * The Plugins page, as `connections-page.tsx` lays it out on Yours: the
 * header, the search and its tabs, then the Suggested tray, and once Linear
 * is connected the Connected tray above it. Every layer is placed directly
 * on the page, so they all stand in one space.
 */
function PluginsPage({ t }: { t: number }) {
  const dock = along(t, AT.dock, DOCK_MS, easeInOutCubic);
  // Linear lifts toward the camera as it crosses, and sets down in its place.
  const flight = Math.sin(Math.PI * dock);
  const dim = along(t, AT.dim, 200) * (1 - along(t, AT.modalBack, 250));
  const place = [
    { x: COLUMN[0], y: ROW[0] + DOCK_DROP * dock },
    { x: mix(COLUMN[1], COLUMN[0], dock), y: ROW[0] },
    { x: mix(COLUMN[0], COLUMN[1], dock), y: mix(ROW[1], ROW[0] + DOCK_DROP, dock) },
    { x: mix(COLUMN[1], COLUMN[0], dock), y: ROW[1] + DOCK_DROP * dock }
  ];
  return (
    <>
      <div className="absolute inset-0" style={{ ...PAGE_SHELL, backgroundColor: CONSOLE.page }} />
      <Header t={t} />
      {/* Connected opens where Suggested was, uncovered as Suggested moves down. */}
      {dock > 0 && <Tray rows={1} title="Connected" y={GROUP.top} z={Z.connected} />}
      <Tray rows={2} style={settle(t, 200)} title="Suggested" y={GROUP.top + DOCK_DROP * dock} z={Z.suggested} />
      {APPS.map((app, slot) => {
        const linear = slot === LINEAR;
        return (
          <AppCardReplica
            action={linear ? <LinearPill t={t} /> : <ConnectPill />}
            app={app}
            avatar={linear ? along(t, AT.avatar, 260, outCubic) : 0}
            hover={linear ? along(t, AT.cardHover, 300, outCubic) * (1 - along(t, AT.dim, 200)) + along(t, AT.dockedHover, 250, outCubic) : 0}
            key={app.name}
            lifted={linear ? flight : 0}
            slot={slot}
            t={t}
            x={place[slot]!.x}
            y={place[slot]!.y}
          />
        );
      })}
      <ConnectMenu t={t} />
      {/* The modal's scrim, on the page, inset so that standing off it, it still ends at the page's edge. */}
      {dim > 0 && (
        <div className="absolute" style={{ inset: 1.5, borderRadius: 12.5, backgroundColor: `rgba(10, 10, 12, ${0.32 * dim})`, transform: `translateZ(${Z.dim}px)` }} />
      )}
    </>
  );
}

/** `PaneHeader` and the search row, each settling in just ahead of the cards. */
function Header({ t }: { t: number }) {
  return (
    <>
      <div className="text-page-title absolute flex items-center" style={{ left: GROUP.left, top: 16, height: 30, color: CONSOLE.text, ...settle(t, 0) }}>
        Plugins
      </div>
      <div className="text-page-subtitle absolute" style={{ left: GROUP.left, top: 50, color: CONSOLE.muted, ...settle(t, 70) }}>
        Connect your tools and services
      </div>
      <div className="absolute flex items-center" style={{ left: GROUP.left, top: 92, width: PAGE_W - 2 * GROUP.left, height: 34, gap: 8, ...settle(t, 110) }}>
        {/* `SearchBar` */}
        <span
          className="text-body flex flex-1 items-center"
          style={{ height: 34, gap: 8, padding: "0 12px", borderRadius: 8, border: `1px solid ${CONSOLE.border}`, backgroundColor: CONSOLE.surface, color: CONSOLE.muted }}
        >
          <SearchIcon style={{ width: 18, height: 18 }} />
          Search
        </span>
        {/* `FilterTabs`, on Yours */}
        <span className="flex items-center" style={{ gap: 4 }}>
          <span className="text-action flex items-center" style={{ height: 34, padding: "0 12px", borderRadius: 8, backgroundColor: CONSOLE.tray, color: CONSOLE.text }}>
            Yours
          </span>
          <span className="text-action flex items-center" style={{ height: 34, padding: "0 12px", borderRadius: 8, color: CONSOLE.muted }}>
            Browse
          </span>
        </span>
      </div>
    </>
  );
}

/** A `CardGroup` tray with `rows` rows of cards, and its title. */
function Tray({ title, y, z, rows, style }: { title: string; y: number; z: number; rows: number; style?: CSSProperties }) {
  return (
    <div
      className="absolute"
      style={{
        left: GROUP.left,
        top: y,
        width: PAGE_W - 2 * GROUP.left,
        height: trayHeight(rows),
        borderRadius: 9,
        backgroundColor: CONSOLE.tray,
        ...style,
        transform: `translateZ(${z}px) ${style?.transform ?? ""}`
      }}
    >
      <span className="text-section-title absolute" style={{ left: 13, top: 13, color: CONSOLE.text }}>
        {title}
      </span>
    </div>
  );
}

/**
 * `AppCard`, dealt like a card onto its tray. `lifted` raises it toward the
 * camera with its shadow, as it moves to another tray; `hover` darkens its
 * edge as the pointer does.
 */
function AppCardReplica({ t, app, slot, x, y, hover, lifted, avatar, action }: {
  t: number;
  app: (typeof APPS)[number];
  slot: number;
  x: number;
  y: number;
  hover: number;
  lifted: number;
  avatar: number;
  action: ReactNode;
}) {
  const start = DEAL_FIRST + slot * DEAL_EVERY;
  const away = 1 - along(t, start, DEAL_MS, outCubic);
  return (
    <div
      className="absolute flex flex-col"
      style={{
        left: x,
        top: y,
        width: CARD_W,
        height: CARD_H,
        padding: 14,
        gap: 10,
        borderRadius: 12,
        border: `1px solid ${mixColour(CONSOLE.border, CONSOLE.borderStrong, clamp01(hover))}`,
        backgroundColor: CONSOLE.surface,
        color: CONSOLE.text,
        opacity: along(t, start, 140),
        ...dealt(away, Z.card + (Z.flight - Z.card) * lifted, clamp01(Math.max(away, lifted)))
      }}
    >
      <div className="flex items-center justify-between" style={{ height: 40, gap: 12 }}>
        <div className="flex min-w-0 items-center" style={{ gap: 12 }}>
          <span
            className="flex shrink-0 items-center justify-center"
            style={{ width: 40, height: 40, borderRadius: 10, border: `1px solid ${CONSOLE.border}`, backgroundColor: CONSOLE.surface, color: app.colour }}
          >
            <app.Mark style={{ width: 24, height: 24 }} />
          </span>
          <span className="flex min-w-0 items-center" style={{ gap: 6 }}>
            <span className="text-item-title truncate">{app.name}</span>
            {avatar > 0 && <Avatar shown={avatar} />}
          </span>
        </div>
        {action}
      </div>
      <p className="text-body line-clamp-2" style={{ color: CONSOLE.muted }}>
        {app.description}
      </p>
    </div>
  );
}

/**
 * `CardConnectButton`'s label: the words, then the chevron that says there is
 * a choice. `split` spaces them as the connected pill's two halves are.
 */
function PillLabel({ label, split = false }: { label: string; split?: boolean }) {
  return (
    <span className="text-action flex items-center justify-end whitespace-nowrap" style={{ gridArea: "1 / 1", gap: split ? 12 : 4, padding: split ? "0 6px 0 10px" : "0 10px" }}>
      {label}
      <ChevronDownIcon style={{ width: 14, height: 14, color: CONSOLE.muted }} />
    </span>
  );
}

function ConnectPill() {
  return (
    <span className="grid shrink-0 items-center" style={{ height: 28, borderRadius: 7, backgroundColor: CONSOLE.chip }}>
      <PillLabel label="Connect" />
    </span>
  );
}

/**
 * Linear's pill: lit as the pointer comes over it, pressed, then, once Linear
 * is connected, rolling over to Manage, the one word going up and out of the
 * pill as the other comes up into it.
 */
function LinearPill({ t }: { t: number }) {
  const hover = along(t, AT.pillHover, 200) * (1 - along(t, AT.toRow, 200));
  const press = clickAt(t, AT.open);
  const manage = along(t, AT.manage, 260, easeInOutCubic);
  return (
    <span
      className="grid shrink-0 items-center overflow-hidden"
      style={{
        height: 28,
        borderRadius: 7,
        backgroundColor: mixColour(mixColour(CONSOLE.chip, CONSOLE.tray, hover), CONSOLE.chipPressed, Math.max(0, press)),
        transform: `scale(${1 - 0.06 * press})`
      }}
    >
      <span className="grid" style={{ gridArea: "1 / 1", opacity: 1 - manage, transform: `translateY(${-28 * manage}px)` }}>
        <PillLabel label="Connect" />
      </span>
      <span className="grid" style={{ gridArea: "1 / 1", opacity: manage, transform: `translateY(${28 * (1 - manage)}px)` }}>
        <PillLabel label="Manage" split />
      </span>
    </span>
  );
}

/** `ConnectedUserAvatars` with the one person who connected it. */
function Avatar({ shown }: { shown: number }) {
  return (
    <span
      className="grid shrink-0 place-items-center rounded-full text-white"
      style={{ width: 18, height: 18, border: `1px solid ${CONSOLE.surface}`, backgroundColor: "#1a73e8", fontSize: 7.5, fontWeight: 500, opacity: shown, transform: `scale(${mix(0.8, 1, shown)})` }}
    >
      AK
    </span>
  );
}

/** `ConnectMenuContent` under Linear's pill, opening as it is pressed: Connect for me, for your own account. */
function ConnectMenu({ t }: { t: number }) {
  const opened = along(t, AT.open + 30, 200, outCubic);
  const closed = along(t, AT.choose + 100, 120, outCubic);
  const shown = along(t, AT.open + 30, 120) * (1 - closed);
  if (shown <= 0) return null;
  return (
    <div
      className="absolute"
      style={{
        ...MENU,
        padding: 4,
        borderRadius: 7,
        border: `1px solid ${CONSOLE.border}`,
        backgroundColor: CONSOLE.surface,
        boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -2px rgba(0, 0, 0, 0.1)",
        opacity: shown,
        transformOrigin: "100% 0",
        transform: `translate3d(0, ${-8 * (1 - opened)}px, ${Z.menu}px) scale(${(0.95 + 0.05 * opened) * (1 - 0.05 * closed)})`
      }}
    >
      <div
        className="flex items-center justify-between whitespace-nowrap"
        style={{ height: 32, gap: 32, padding: "0 10px", borderRadius: 5, backgroundColor: mixColour(CONSOLE.surface, CONSOLE.chip, along(t, AT.toRow + 120, 120)) }}
      >
        <span className="text-action" style={{ color: CONSOLE.text }}>
          Connect for me
        </span>
        <span className="text-body" style={{ color: CONSOLE.muted }}>
          Personal
        </span>
      </div>
    </div>
  );
}

/** The design size of the plugin modal's connecting view, and how small it shows. */
const MODAL_W = 340;
const MODAL_H = 188;
const MODAL_SCALE = 0.6;

/**
 * The plugin modal's connecting view, coming forward over the page, its
 * spinner turning, then going back by itself once the connection is made, as
 * it does for a new account: quickly, so its words never sit long over the
 * card's.
 */
function ConnectingModal({ t }: { t: number }) {
  const out = along(t, AT.modal, 420, outBack(1.2));
  const back = along(t, AT.modalBack, 160, outCubic);
  if (out <= 0 || back >= 1) return null;
  return (
    <div
      style={{
        ...centredAt(CENTRE_X, CENTRE_Y, MODAL_W, MODAL_H),
        padding: 18,
        borderRadius: 16,
        border: `1px solid ${CONSOLE.borderStrong}`,
        backgroundColor: CONSOLE.surface,
        color: CONSOLE.text,
        boxShadow: "0 30px 60px -24px rgba(13, 27, 62, 0.45)",
        opacity: Math.min(1, out * 1.5) * (1 - back),
        transform: `translateY(${mix(26, 0, out) + 22 * back}px) scale(${MODAL_SCALE * (mix(0.8, 1, out) - 0.2 * back)})`
      }}
    >
      <div className="flex items-center justify-between" style={{ height: 30 }}>
        <span className="flex items-center" style={{ gap: 10 }}>
          <span className="grid place-items-center" style={{ width: 24, height: 24 }}>
            <LinearMark style={{ width: 20, height: 20 }} />
          </span>
          <span className="text-section-title">Linear</span>
        </span>
        <span className="grid place-items-center" style={{ width: 30, height: 30, borderRadius: 9, color: CONSOLE.muted }}>
          <XIcon style={{ width: 16, height: 16 }} />
        </span>
      </div>
      <div className="flex flex-col items-center" style={{ gap: 8, padding: "20px 0" }}>
        <LoaderIcon style={{ width: 24, height: 24, marginBottom: 4, color: CONSOLE.muted, transform: `rotate(${SPIN * (t - AT.modal)}deg)` }} />
        <span className="text-body whitespace-nowrap">Making a secure connection to Linear…</span>
        <span className="text-body">This only takes a moment.</span>
      </div>
    </div>
  );
}

// ---- Scene 3: the line, on the deep blue panel -------------------------------------

function LineScene({ t, pitch }: SceneProps) {
  return (
    <NightLines
      lines={[
        <>
          <Lit>Plugins</Lit> let Puffle
        </>,
        "work in your apps."
      ]}
      pitch={pitch}
      t={t}
    />
  );
}
