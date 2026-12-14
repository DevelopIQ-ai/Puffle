"use client";

import { cn } from "@/lib/utils";
import { useState } from "react";

/** The site's favicon, or its initial once the favicon fails to load. */
export function SourceIcon({ className, host }: { className?: string; host: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <span aria-hidden className={cn("flex size-4 items-center justify-center rounded-full bg-muted text-[10px] uppercase text-muted-foreground", className)}>
        {host.charAt(0)}
      </span>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      alt=""
      className={cn("size-4 rounded-sm", className)}
      onError={() => setFailed(true)}
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=32`}
    />
  );
}
