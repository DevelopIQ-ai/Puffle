import type { ReactNode } from "react";
import { TrashIcon } from "@/components/ui/icons";
import { IconButton } from "@/components/ui/icon-button";
import { cn } from "@/lib/utils";

/** The bordered box that holds a trigger's rows, divided by hairlines. */
export function TriggerCard({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      data-slot="trigger-card"
      className={cn(
        "divide-y divide-[#EAEAEA] rounded-[10px] border border-[#EAEAEA] bg-card dark:divide-border dark:border-border",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** One sentence-style line of a trigger: a leading icon, pills, and a trailing action. */
export function TriggerRow({
  icon,
  trailing,
  className,
  children,
}: {
  icon?: ReactNode;
  trailing?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("flex items-start gap-2 px-3 py-2.5", className)}>
      {icon && <span className="flex h-7 shrink-0 items-center">{icon}</span>}
      {/* The icon sits in a 28px box, so a row of plain words keeps that height
          too and its text lines up with the icon rather than the row's top. */}
      <div className="flex min-h-7 min-w-0 flex-1 flex-wrap items-center gap-2">{children}</div>
      {trailing && <span className="flex h-7 shrink-0 items-center">{trailing}</span>}
    </div>
  );
}

export function TriggerRemoveButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <IconButton aria-label={label} onClick={onClick}>
      <TrashIcon />
    </IconButton>
  );
}
