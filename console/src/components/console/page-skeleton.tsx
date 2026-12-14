"use client"

import { AppCard } from "@/components/ui/app-card"
import { AppRow } from "@/components/ui/app-row"
import { CardGroup } from "@/components/ui/card-group"
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton"
import type { ConsoleView } from "@/lib/console-routes"
import { cn } from "@/lib/utils"
import { DriveGridSkeleton } from "./drive-folder"

/**
 * One band of a page's loader. A page is described as the bands it is made of,
 * top to bottom, and each band is drawn with the real component it stands in
 * for (the grey tray is a real CardGroup, a card is a real AppCard), so the
 * loader lands on the same edges, heights and gaps as the page it becomes.
 */
export type SkeletonBlock =
  /** The page title and subtitle, as PaneHeader draws them. */
  | { kind: "header"; action?: boolean; className?: string }
  /** A search box, with the given number of view tabs or a filter button after it. */
  | { kind: "toolbar"; tabs?: number; filter?: boolean; className?: string }
  /** A row of filter pills. */
  | { kind: "pills"; count: number; className?: string }
  /** A grey tray of app cards in a grid. */
  | { kind: "cards"; count: number; columns?: 1 | 2 | 3 | 4; subtitle?: boolean; className?: string }
  /** A grey tray holding a white list, as Setup and Skills draw theirs. */
  | { kind: "rows"; count: number; title?: boolean; className?: string }
  /** A titled section of app rows, two to a line, as Plugins draws its catalog. */
  | { kind: "apps"; count: number; className?: string }
  /** A grid of drive folders, as Drives draws them. */
  | { kind: "drives"; count: number; className?: string }

/** The widths the bars cycle through, so the loader reads as varied text rather than a grid. */
const WIDTHS = ["w-[35px]", "w-[44px]", "w-[62px]", "w-[66px]", "w-[50px]", "w-[40px]"]
const TITLES = ["w-[92px]", "w-[74px]", "w-[108px]", "w-[84px]", "w-[66px]", "w-[98px]"]

function Header({ action }: { action?: boolean }) {
  return (
    <div>
      <div className="flex min-h-[30px] items-center gap-2.5">
        <SkeletonLine line={26} className="h-[18px] w-[132px]" />
        {action && <Skeleton className="ml-auto h-[30px] w-[96px] rounded-[8px]" />}
      </div>
      <div className="mt-1">
        <SkeletonLine line={20} className="h-3 w-[220px]" delay={90} />
      </div>
    </div>
  )
}

/** A control's outline with a short bar where its label goes. */
function Chip({ index }: { index: number }) {
  return (
    <span className="flex h-[34px] items-center px-3">
      <Skeleton className={cn("h-2.5", WIDTHS[index % WIDTHS.length])} delay={index * 60} />
    </span>
  )
}

function Toolbar({ tabs = 0, filter }: { tabs?: number; filter?: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <div className="flex h-[34px] flex-1 items-center gap-2 rounded-[8px] border border-[#EAEAEA] bg-card px-3 dark:border-border">
        <Skeleton className="size-[14px] rounded-full" />
        <Skeleton className="h-2.5 w-[52px]" />
      </div>
      {tabs > 0 && (
        <div className="flex shrink-0 items-center gap-1">
          {Array.from({ length: tabs }, (_, index) => <Chip index={index} key={index} />)}
        </div>
      )}
      {filter && (
        <span className="flex size-9 shrink-0 items-center justify-center rounded-[8px] border border-border bg-background dark:border-[var(--puffle-border-subtle)]">
          <Skeleton className="size-4 rounded-[4px]" />
        </span>
      )}
    </div>
  )
}

function Cards({ count, columns = 3, subtitle }: { count: number; columns?: 1 | 2 | 3 | 4; subtitle?: boolean }) {
  return (
    <CardGroup
      title={<SkeletonLine line={22} className="h-3.5 w-[96px]" />}
      subtitle={subtitle ? <SkeletonLine line={18} className="h-2.5 w-[300px] max-w-full" delay={60} /> : undefined}
      headerClassName="mb-2.5"
      layout="grid"
      columns={columns}
      gap="md"
      contentClassName="gap-3"
    >
      {Array.from({ length: count }, (_, index) => (
        <AppCard
          key={index}
          aria-hidden
          className="pointer-events-none"
          logo={<Skeleton className="size-full rounded-none" delay={index * 70} />}
          title={<SkeletonLine line={20} className={cn("h-3", TITLES[index % TITLES.length])} delay={index * 70} />}
          action={<Skeleton className="h-7 w-[74px] rounded-[var(--puffle-radius-md)]" delay={index * 70} />}
          description={<>
            <SkeletonLine line={18} className="h-2.5 w-[92%]" delay={index * 70 + 60} />
            <SkeletonLine line={18} className="h-2.5 w-[64%]" delay={index * 70 + 120} />
          </>}
        />
      ))}
    </CardGroup>
  )
}

function Rows({ count, title }: { count: number; title?: boolean }) {
  return (
    <CardGroup
      title={title ? <SkeletonLine line={22} className="h-3.5 w-[96px]" /> : undefined}
      className="shadow-none"
      headerClassName="mb-2.5"
      layout="stack"
      gap="none"
    >
      <div className="divide-y divide-[var(--puffle-panel-border)] rounded-[10px] border border-[var(--puffle-panel-border)] bg-[var(--puffle-panel)] shadow-[var(--puffle-panel-shadow)] dark:border-0">
        {Array.from({ length: count }, (_, index) => (
          <div className="flex items-center gap-3 px-4 py-3" key={index}>
            <Skeleton className="size-8 rounded-[8px]" delay={index * 70} />
            <div className="flex min-w-0 flex-1 flex-col">
              <SkeletonLine line={20} className={cn("h-3", TITLES[index % TITLES.length], "min-w-[140px]")} delay={index * 70} />
              <SkeletonLine line={18} className="h-2.5 w-[55%]" delay={index * 70 + 60} />
            </div>
            <Skeleton className="h-7 w-[64px] rounded-[var(--puffle-radius-md)]" delay={index * 70} />
          </div>
        ))}
      </div>
    </CardGroup>
  )
}

function Apps({ count }: { count: number }) {
  return (
    <CardGroup
      variant="ghost"
      title={<SkeletonLine line={22} className="h-3.5 w-[96px]" />}
      headerClassName="mb-1 px-0"
      layout="grid"
      columns={2}
      gap="none"
      contentClassName="-mx-2.5 w-auto gap-x-4 gap-y-0.5"
    >
      {Array.from({ length: count }, (_, index) => (
        <AppRow
          key={index}
          aria-hidden
          className="pointer-events-none"
          logo={<Skeleton className="rounded-[8px]" delay={index * 70} />}
          title={<SkeletonLine line={20} className={cn("h-3", TITLES[index % TITLES.length])} delay={index * 70} />}
          description={<SkeletonLine line={18} className="h-2.5 w-[80%]" delay={index * 70 + 60} />}
          action={<Skeleton className="h-7 w-[74px] rounded-[var(--puffle-radius-md)]" delay={index * 70} />}
        />
      ))}
    </CardGroup>
  )
}

/** Where each band sits below the one above it, matching the real pages. */
const SPACING: Record<SkeletonBlock["kind"], string> = {
  header: "mb-[22px]",
  toolbar: "mb-2",
  pills: "mb-8",
  cards: "mb-3",
  rows: "mb-3",
  apps: "mb-7",
  drives: "mb-6"
}

/** The bands alone, for a page that keeps its real header and loads its body. */
export function SkeletonBlocks({ blocks }: { blocks: readonly SkeletonBlock[] }) {
  return (
    <div aria-hidden className="flex flex-col">
      {blocks.map((block, index) => (
        <div className={block.className ?? SPACING[block.kind]} key={index}>
          {block.kind === "header" ? <Header action={block.action} />
            : block.kind === "toolbar" ? <Toolbar tabs={block.tabs} filter={block.filter} />
              : block.kind === "pills" ? (
                <div className="flex items-center gap-1">
                  {Array.from({ length: block.count }, (_, pill) => <Chip index={pill + 1} key={pill} />)}
                </div>
              )
                : block.kind === "cards" ? <Cards count={block.count} columns={block.columns} subtitle={block.subtitle} />
                  : block.kind === "apps" ? <Apps count={block.count} />
                    : block.kind === "drives" ? <DriveGridSkeleton count={block.count} />
                    : <Rows count={block.count} title={block.title} />}
        </div>
      ))}
    </div>
  )
}

/**
 * A whole page's loader in the page's own column. Pass a preset from
 * PAGE_SKELETONS, or describe a new page's bands directly.
 */
export function PageSkeleton({ blocks, label = "Loading", className }: {
  blocks: readonly SkeletonBlock[]
  /** What the wait is announced as, once, to assistive technology. */
  label?: string
  className?: string
}) {
  return (
    <div className={cn("content", className)} data-slot="page-skeleton">
      <p className="sr-only" role="status">{label}</p>
      <SkeletonBlocks blocks={blocks} />
    </div>
  )
}

/** The Plugins page below its header: its first two sections of apps. */
export const PLUGINS_BODY_SKELETON: readonly SkeletonBlock[] = [
  { kind: "apps", count: 4 },
  { kind: "apps", count: 6 }
]

/** The Drives page below its header: one grid of folders. */
export const DRIVES_BODY_SKELETON: readonly SkeletonBlock[] = [{ kind: "drives", count: 3 }]

/** Each console page's loader, drawn in that page's shape. */
export const PAGE_SKELETONS: Record<Exclude<ConsoleView, "chats">, readonly SkeletonBlock[]> = {
  connections: [
    { kind: "header" },
    { kind: "toolbar", tabs: 3, className: "mb-6" },
    ...PLUGINS_BODY_SKELETON
  ],
  setup: [{ kind: "header" }, { kind: "rows", count: 3, title: true }, { kind: "rows", count: 3, title: true }],
  // Automations waits in its own pane, so this is only a fallback shape.
  automations: [{ kind: "header", action: true }, { kind: "toolbar" }],
  skills: [{ kind: "header", action: true }, { kind: "toolbar" }, { kind: "rows", count: 5 }],
  drives: [{ kind: "header", action: true }, { kind: "toolbar", filter: true, className: "mb-8" }, ...DRIVES_BODY_SKELETON],
  memory: [{ kind: "header" }, { kind: "rows", count: 6 }],
  instructions: [{ kind: "header" }, { kind: "rows", count: 4 }],
  organization: [{ kind: "header" }, { kind: "rows", count: 4 }],
  members: [{ kind: "header" }, { kind: "rows", count: 4 }],
  account: [{ kind: "header" }, { kind: "rows", count: 2 }],
  // Codex, Claude, OpenAI, Anthropic and OpenRouter right under the page header.
  models: [{ kind: "header" }, { kind: "rows", count: 5 }],
  environment: [{ kind: "header", action: true }, { kind: "toolbar", tabs: 2 }, { kind: "rows", count: 5 }],
  mcp: [{ kind: "header" }, { kind: "rows", count: 3 }],
  experimental: [{ kind: "header" }, { kind: "rows", count: 1 }],
  billing: [{ kind: "header", action: true }, { kind: "cards", count: 2, columns: 2 }, { kind: "rows", count: 3 }]
}

/** What each page's wait is announced as. */
export const PAGE_SKELETON_LABELS: Record<Exclude<ConsoleView, "chats">, string> = {
  connections: "Loading apps...",
  setup: "Loading setup...",
  automations: "Loading agents...",
  skills: "Loading skills...",
  drives: "Loading drives...",
  memory: "Loading memory...",
  instructions: "Loading instructions...",
  organization: "Loading organization...",
  members: "Loading members...",
  account: "Loading account...",
  models: "Loading models...",
  environment: "Loading environment variables...",
  mcp: "Loading...",
  experimental: "Loading experimental features...",
  billing: "Loading subscription..."
}
