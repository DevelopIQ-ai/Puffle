"use client";

import { useEffect, useState } from "react";

import { THINKING_VERB_MS, thinkingVerbAt } from "@/lib/thinking-verbs";
import { cn } from "@/lib/utils";

/** A verb that changes every couple of seconds while Puffle works. Only the mark beside it moves. */
export function ThinkingVerb({ className }: { className?: string }) {
  const [verb, setVerb] = useState(() => thinkingVerbAt(Date.now()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const now = Date.now();
      setVerb(thinkingVerbAt(now));
      timer = setTimeout(tick, THINKING_VERB_MS - (now % THINKING_VERB_MS) + 5);
    };
    tick();
    return () => clearTimeout(timer);
  }, []);
  return <span key={verb} className={cn("thinking-verb", className)}>{verb}</span>;
}
