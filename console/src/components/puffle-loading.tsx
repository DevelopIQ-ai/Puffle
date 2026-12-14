import type { ReactNode } from "react";

import { PuffleMark } from "@/components/puffle-mark";
import { cn } from "@/lib/utils";

/**
 * Puffle hopping in place while something loads: it squashes, springs up,
 * lands with a puff of dust, and blinks between hops. The label is the one
 * thing announced; the mascot is decoration.
 */
export function PuffleLoading({ label, size = "md", decorative = false, className }: {
  label?: ReactNode;
  size?: "sm" | "md" | "lg";
  /** Set when a status around it already says what is loading. */
  decorative?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("puffle-loading", `puffle-loading-${size}`, className)} data-puffle-loading=""
      {...decorative ? { "aria-hidden": true } : { role: "status" }}>
      <span className="puffle-loading-stage" aria-hidden="true">
        <span className="puffle-loading-shadow" />
        <span className="puffle-loading-puff puffle-loading-puff-left" />
        <span className="puffle-loading-puff puffle-loading-puff-right" />
        <span className="puffle-loading-hop">
          <PuffleMark animate="bob" className="puffle-loading-mark" />
        </span>
      </span>
      {decorative ? null : label === undefined ? <span className="sr-only">Loading</span> : <span className="puffle-loading-label">{label}</span>}
    </div>
  );
}

/** A whole screen's wait: Puffle hopping in the middle of the page. */
export function PuffleLoadingScreen({ label, className }: { label?: ReactNode; className?: string }) {
  return (
    <main className={cn("min-h-screen w-full bg-background flex items-center justify-center font-sans px-6", className)}>
      <PuffleLoading label={label} size="lg" />
    </main>
  );
}
