"use client";

import { Hint } from "@/components/ui/hint";
import { cn } from "@/lib/utils";

export interface UsageLimit {
  label: string;
  remainingPercent: number;
  resetsAt: string | null;
}

const SIZE = 16;
const LABELED_SIZE = 24;
const STROKE = 2;

/** What is left of one limit window as a ring, with the full reading on hover. */
export function UsageRing({ limit, className, showLabel = true }: { limit: UsageLimit; className?: string; showLabel?: boolean }) {
  const remaining = Math.max(0, Math.min(100, Math.round(limit.remainingPercent)));
  const label = usageLimitLabel(limit);
  const size = showLabel ? LABELED_SIZE : SIZE;
  const radius = (size - STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <Hint label={label}>
      <span aria-label={label} className={cn("inline-flex shrink-0 items-center gap-1 text-[12px] text-muted-foreground tabular-nums", className)} role="img">
        <span aria-hidden="true" className="relative inline-flex shrink-0 items-center justify-center" style={{ height: size, width: size }}>
          <svg className="absolute inset-0 -rotate-90" height={size} viewBox={`0 0 ${size} ${size}`} width={size}>
            <circle className="stroke-current opacity-20" cx={size / 2} cy={size / 2} fill="none" r={radius} strokeWidth={STROKE} />
            {remaining > 0 && (
              <circle
                className="stroke-foreground transition-[stroke-dashoffset] duration-300"
                cx={size / 2}
                cy={size / 2}
                fill="none"
                r={radius}
                strokeDasharray={circumference}
                strokeDashoffset={circumference * (1 - remaining / 100)}
                strokeLinecap="round"
                strokeWidth={STROKE}
              />
            )}
          </svg>
          {showLabel && <span className="relative text-[8px] font-medium leading-none">{usageLimitShortLabel(limit.label)}</span>}
        </span>
        <span aria-hidden="true" className="w-[36px]">{remaining}%</span>
      </span>
    </Hint>
  );
}

export function UsageRings({ limits, className }: { limits: readonly UsageLimit[]; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-2", className)}>
      {limits.map((limit) => <UsageRing key={`${limit.label}-${limit.resetsAt ?? "unknown"}`} limit={limit} />)}
    </span>
  );
}

export function usageLimitShortLabel(label: string): string {
  if (label === "Weekly") return "Wk";
  const span = /^(\d+) (hour|day)$/.exec(label);
  return span === null ? label : `${span[1]}${span[2] === "hour" ? "h" : "d"}`;
}

export function usageLimitLabel(limit: UsageLimit): string {
  const remaining = Math.max(0, Math.min(100, Math.round(limit.remainingPercent)));
  return `${limit.label}: ${remaining}% left${limit.resetsAt === null ? "" : `, resets ${formatUsageReset(limit.resetsAt)}`}`;
}

export function formatUsageReset(value: string): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "later";
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}
