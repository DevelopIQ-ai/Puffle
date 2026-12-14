"use client";

import { OverflowHint } from "@/components/ui/overflow-hint";
import { cn } from "@/lib/utils";

/**
 * Text that ends in an ellipsis when it does not fit, and says the whole of
 * itself on hover when it did not. The measuring lives in `OverflowHint`, which
 * the directory's cards use too.
 */
export function TruncatedText({ text, className }: { text: string; className?: string }) {
  return (
    <OverflowHint className={cn("truncate", className)} label={text}>
      {text}
    </OverflowHint>
  );
}
