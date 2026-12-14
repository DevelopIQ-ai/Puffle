"use client";

import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** The drive grid, shared by the page and its loader so both keep the same columns. */
export const driveGridClass = "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4";

/** A drive card's outer box: the folder tab sits in its top padding. */
export const driveFolderClass = "group relative flex flex-col justify-end pt-3 pb-2.5 px-2.5 min-h-[165px]";

/** The white sheet inside the folder that holds the drive's name, members and count. */
export const driveFolderBodyClass = "relative z-10 flex flex-col justify-end p-3.5 rounded-[13px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border-subtle)] shadow-2xs dark:shadow-[var(--puffle-tile-shadow)] dark:group-hover:border-[var(--puffle-border-strong)] transition-[border-color,box-shadow] min-h-[118px] mt-6";

/** The grey folder shape behind a drive card. */
export function DriveFolderSilhouette() {
  return (
    <div className="absolute inset-0 pointer-events-none">
      <svg
        className="w-full h-full overflow-visible"
        viewBox="0 0 340 165"
        preserveAspectRatio="none"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <path
          d="M 1 20
             C 1 9.5 9.5 1 20 1
             L 82 1
             C 93 1 99 15 111 15
             L 320 15
             C 330.5 15 339 23.5 339 34
             L 339 145
             C 339 155.5 330.5 164 320 164
             L 20 164
             C 9.5 164 1 155.5 1 145
             Z"
          className="fill-[#EAEAEA] dark:fill-[var(--puffle-tray)] group-hover:fill-[#E0E0E0] dark:group-hover:fill-[var(--puffle-tray)] stroke-[#EAEAEA] dark:stroke-[var(--puffle-tray)] group-hover:stroke-[#D0D0D0] dark:group-hover:stroke-[var(--puffle-tray)] transition-colors duration-150"
          strokeWidth="1.25"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
    </div>
  );
}

const NAME_WIDTHS = ["w-[96px]", "w-[72px]", "w-[110px]", "w-[84px]", "w-[64px]", "w-[100px]"];

/** One drive card drawn empty, in the real card's folder and sheet. */
function DriveFolderSkeleton({ index }: { index: number }) {
  const delay = index * 70;
  return (
    <div aria-hidden className={cn(driveFolderClass, "pointer-events-none")}>
      <DriveFolderSilhouette />
      <div className={driveFolderBodyClass}>
        <div className="flex items-center gap-2 mb-3">
          <Skeleton className="size-4 rounded-[4px]" delay={delay} />
          <SkeletonLine line={20} className={cn("h-3", NAME_WIDTHS[index % NAME_WIDTHS.length])} delay={delay} />
        </div>
        <div className="w-full h-px bg-muted mb-2.5" />
        <div className="flex items-center justify-between gap-2 min-h-[22px]">
          <Skeleton className="size-5.5 rounded-full" delay={delay + 60} />
          <Skeleton className="h-2.5 w-[44px]" delay={delay + 60} />
        </div>
      </div>
    </div>
  );
}

/** The drive grid while the drives load. */
export function DriveGridSkeleton({ count }: { count: number }) {
  return (
    <div aria-hidden className={driveGridClass}>
      {Array.from({ length: count }, (_, index) => <DriveFolderSkeleton index={index} key={index} />)}
    </div>
  );
}
