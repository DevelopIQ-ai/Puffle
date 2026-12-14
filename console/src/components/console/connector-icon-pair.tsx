import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface ConnectorIconPairProps {
  leftIcon: ReactNode;
  rightIcon: ReactNode;
  className?: string;
  iconBoxClassName?: string;
  connectingLineClassName?: string;
}

/**
 * A generic icon pair component showing two integration/brand marks in
 * bordered square boxes with a connecting line between them.
 */
export function ConnectorIconPair({
  leftIcon,
  rightIcon,
  className,
  iconBoxClassName,
  connectingLineClassName
}: ConnectorIconPairProps) {
  return (
    <div className={cn("inline-flex items-center gap-0", className)}>
      <div
        className={cn(
          "size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2.5 shadow-2xs text-foreground",
          iconBoxClassName
        )}
      >
        <div className="size-full flex items-center justify-center [&>svg]:size-full [&>img]:size-full [&>img]:object-contain">
          {leftIcon}
        </div>
      </div>

      <div
        className={cn(
          "w-12 h-px bg-border shrink-0",
          connectingLineClassName
        )}
      />

      <div
        className={cn(
          "size-12 rounded-[10px] bg-card border border-[#EAEAEA] dark:border-[var(--puffle-border)] flex items-center justify-center p-2.5 shadow-2xs text-foreground",
          iconBoxClassName
        )}
      >
        <div className="size-full flex items-center justify-center [&>svg]:size-full [&>img]:size-full [&>img]:object-contain">
          {rightIcon}
        </div>
      </div>
    </div>
  );
}
